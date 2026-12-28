import { useState, useEffect, useRef, useCallback } from "react";
import { CameraOff, Flashlight, FlashlightOff, Keyboard, Search, Camera } from "lucide-react";
import type { Html5Qrcode as Html5QrcodeInstance } from "html5-qrcode";
import { useMessages } from "~/i18n";
import { scannerMessages } from "~/i18n/scanner";
import { searchFieldProps } from "~/components/ui/input";
import { cameraContext, cameraProblem, type CameraProblem } from "./camera-problem";

/** The camera and the typed code; a keyboard scanner is the page's (`useScanInput`). */
interface BarcodeScannerProps {
  onScan: (code: string) => void;
  isActive: boolean;
  showTorchButton?: boolean;
}

const SCAN_CONFIG = {
  fps: 15,
  qrbox: { width: 280, height: 90 },
  aspectRatio: 1.777778,
  disableFlip: true,
};

/** A label counts again only after it has been out of view this long. */
const OUT_OF_VIEW_MS = 2000;
const READER_ID = "barcode-scanner-reader";

export function BarcodeScanner({
  onScan,
  isActive,
  showTorchButton = true,
}: BarcodeScannerProps) {
  const t = useMessages(scannerMessages);
  const [cameraReady, setCameraReady] = useState(false);
  const [cameraError, setCameraError] = useState<CameraProblem | null>(null);
  const [torchOn, setTorchOn] = useState(false);
  const [torchSupported, setTorchSupported] = useState(false);
  const [manualInput, setManualInput] = useState("");
  const [showManual, setShowManual] = useState(false);

  const scannerRef = useRef<Html5QrcodeInstance | null>(null);
  /** The label in view: its code and when a frame last showed it. */
  const inViewRef = useRef<{ code: string; time: number }>({ code: "", time: 0 });
  const onScanRef = useRef(onScan);
  onScanRef.current = onScan;

  // ---- One scan per time a label comes into view ----
  const handleDecodedText = useCallback(
    (decodedText: string) => {
      const now = Date.now();
      const before = inViewRef.current;
      inViewRef.current = { code: decodedText, time: now };
      if (decodedText === before.code && now - before.time < OUT_OF_VIEW_MS) return;
      onScanRef.current(decodedText);
    },
    [],
  );

  // ---- Camera lifecycle ----
  useEffect(() => {
    if (import.meta.env.SSR || !isActive) return;

    let cancelled = false;
    let scanner: Html5QrcodeInstance | null = null;

    async function startScanner() {
      const context = cameraContext();
      // No camera API here (an http page, an old browser): say so before html5-qrcode fails obscurely.
      if (!context.secure || !context.hasMediaDevices || context.policyAllows === false) {
        setCameraError(cameraProblem(null, context));
        return;
      }
      try {
        const { Html5Qrcode, Html5QrcodeSupportedFormats } = await import(
          "html5-qrcode"
        );
        if (cancelled) return;

        scanner = new Html5Qrcode(READER_ID, {
          formatsToSupport: [
            Html5QrcodeSupportedFormats.CODE_128,
            Html5QrcodeSupportedFormats.EAN_13,
            Html5QrcodeSupportedFormats.EAN_8,
            Html5QrcodeSupportedFormats.UPC_A,
            Html5QrcodeSupportedFormats.UPC_E,
            Html5QrcodeSupportedFormats.QR_CODE,
            Html5QrcodeSupportedFormats.CODE_39,
            Html5QrcodeSupportedFormats.ITF,
            Html5QrcodeSupportedFormats.CODABAR,
          ],
          verbose: false,
        });
        scannerRef.current = scanner;

        await scanner.start(
          { facingMode: "environment" },
          SCAN_CONFIG,
          (decodedText) => {
            if (!cancelled) handleDecodedText(decodedText);
          },
          () => {
            // No code in frame — silent
          },
        );

        if (cancelled) return;
        setCameraReady(true);
        setCameraError(null);

        try {
          const caps = scanner.getRunningTrackCameraCapabilities();
          const torch = caps.torchFeature();
          setTorchSupported(torch.isSupported());
        } catch {
          setTorchSupported(false);
        }
      } catch (err: unknown) {
        if (cancelled) return;
        setCameraError(cameraProblem(err, cameraContext()));
        setCameraReady(false);
      }
    }

    void startScanner();

    return () => {
      cancelled = true;
      setCameraReady(false);
      setTorchOn(false);
      setTorchSupported(false);
      const currentScanner = scanner ?? scannerRef.current;
      if (currentScanner?.isScanning) {
        currentScanner.stop().catch(() => {});
      }
      scannerRef.current = null;
    };
  }, [isActive, handleDecodedText]);

  // ---- Torch toggle ----
  const toggleTorch = useCallback(async () => {
    const scanner = scannerRef.current;
    if (!scanner) return;
    try {
      const caps = scanner.getRunningTrackCameraCapabilities();
      const torch = caps.torchFeature();
      const next = !torchOn;
      await torch.apply(next);
      setTorchOn(next);
    } catch {
      // Torch failed
    }
  }, [torchOn]);

  // ---- Manual barcode submit ----
  const handleManualSubmit = (e: { preventDefault(): void }) => {
    e.preventDefault();
    const code = manualInput.trim();
    if (code.length > 0) {
      onScan(code);
      setManualInput("");
    }
  };

  return (
    <div className="relative flex h-full flex-col bg-background">
      <div className="relative min-h-0 flex-1">
        <div
          id={READER_ID}
          className="h-full w-full [&_video]:h-full [&_video]:w-full [&_video]:object-cover"
        />

        {cameraReady ? (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
            <div className="relative h-24 w-72 rounded-lg border-2 border-primary/40">
              <div className="absolute inset-x-2 top-1/2 h-0.5 animate-pulse bg-primary" />
            </div>
          </div>
        ) : null}

        {cameraError ? (
          <div role="alert" className="absolute inset-0 flex flex-col items-center justify-center bg-card p-6 text-center">
            <CameraOff className="mb-3 size-12 text-muted-foreground" />
            <p className="text-body font-medium">{t(`camera_${cameraError}_title`)}</p>
            <p className="mt-2 text-body text-muted-foreground">{t(`camera_${cameraError}_body`)}</p>
            <p className="mt-2 text-body text-muted-foreground">{t("cameraHelp")}</p>
          </div>
        ) : null}

        {!isActive && !cameraError ? (
          <div className="absolute inset-0 flex flex-col items-center justify-center bg-card text-muted-foreground">
            <Camera className="mb-2 size-8" />
            <p className="text-body">{t("cameraPaused")}</p>
          </div>
        ) : null}

        {cameraReady && isActive ? (
          <>
            <div className="absolute bottom-3 inset-s-3 inset-e-3 flex items-center justify-between">
              {showTorchButton && torchSupported ? (
                <button
                  type="button"
                  onClick={() => void toggleTorch()}
                  className="flex h-12 items-center gap-2 rounded-full bg-background/60 px-4 text-body backdrop-blur-sm active:bg-background/80"
                  aria-label={t(torchOn ? "torchOff" : "torchOn")}
                >
                  {torchOn ? <FlashlightOff className="size-5" /> : <Flashlight className="size-5" />}
                  <span>{t("torch")}</span>
                </button>
              ) : (
                <div />
              )}
              <button
                type="button"
                onClick={() => setShowManual(!showManual)}
                className="flex h-12 items-center gap-2 rounded-full bg-background/60 px-4 text-body backdrop-blur-sm active:bg-background/80"
              >
                <Keyboard className="size-5" />
                <span>{t("typeCode")}</span>
              </button>
            </div>
            <div className="absolute inset-e-3 top-3 flex items-center gap-2 rounded-full bg-background/60 px-3 py-1 backdrop-blur-sm">
              <span className="size-2 animate-pulse rounded-full bg-primary" />
              <span className="text-body font-medium">{t("scanning")}</span>
            </div>
          </>
        ) : null}
      </div>

      {showManual || cameraError ? (
        <form method="post" onSubmit={handleManualSubmit} className="flex items-center gap-2 bg-card px-3 py-3" noValidate>
          <input
            type="text"
            {...searchFieldProps}
            value={manualInput}
            onChange={(e) => setManualInput(e.target.value)}
            placeholder={t("codePlaceholder")}
            aria-label={t("codePlaceholder")}
            autoFocus={showManual}
            className="h-12 flex-1 rounded-lg border bg-muted px-4 text-body placeholder:text-muted-foreground focus:border-ring focus:outline-none"
          />
          <button
            type="submit"
            disabled={manualInput.trim().length === 0}
            aria-label={t("find")}
            className="flex size-12 items-center justify-center rounded-lg bg-primary text-primary-foreground active:opacity-80 disabled:opacity-40"
          >
            <Search className="size-5" />
          </button>
        </form>
      ) : null}
    </div>
  );
}
