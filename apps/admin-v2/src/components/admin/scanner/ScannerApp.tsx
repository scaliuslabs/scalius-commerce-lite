import { useState, useCallback, useRef, useEffect, useMemo } from "react";
import { useWebHaptics } from "web-haptics/react";
import {
  Menu,
  ClipboardList,
  X,
  Volume2,
  VolumeOff,
  Smartphone,
  User,
  Clock,
} from "lucide-react";
import { useScanInput } from "~/components/admin/shared/use-scan-input";
import { BarcodeScanner } from "./BarcodeScanner";
import { ManualSheet } from "./ManualSheet";
import { ScanFlash, type FlashState } from "./ScanFlash";
import { ScanHistory } from "./ScanHistory";
import { LastScanBar } from "./LastScanBar";
import { ReceiveMode, useReceiveSession } from "./ReceiveMode";
import { scannerModes, type ScannerMode } from "@scalius/core/auth/rbac/scanner-access";
import {
  postApiV1AdminAuthScannerLink,
  getApiV1AdminInventoryLocations,
  getApiV1AdminInventoryScannerLookup,
  postApiV1AdminInventoryStockAdjust,
  postApiV1AdminInventoryStockSet,
} from "@scalius/api-client/sdk";
import { apiData } from "@/lib/api";
import { AdminApiResponseError, isAdminApiNotFoundError } from "@/lib/admin-api-error";
import { withDashboardBasePath } from "@/lib/dashboard-base-path";
import { Label } from "~/components/ui/label";
import { SearchableSelect } from "~/components/ui/searchable-select";
import { Switch } from "~/components/ui/switch";
import { cn } from "@scalius/shared/utils";
import { setStoreFormatting, type StoreFormatting } from "~/lib/store-time-zone";
import { formatDateTime, formatNumber, translate, useMessages } from "~/i18n";
import { readKitLineRefusal } from "~/i18n/kit-line-refusals";
import { scannerMessages } from "~/i18n/scanner";
import {
  pickScannerLocation,
  readRememberedScannerLocation,
  rememberScannerLocation,
  type ScannerLocation,
} from "./scanner-location";

const MODE_LABEL = {
  "quick-receive": "modeReceive",
  "quick-deduct": "modeDeduct",
  manual: "modeManual",
  receive: "modeReceiveDocument",
} as const;

/** Copy used inside callbacks (reads the current dashboard language). */
const tr = (key: keyof typeof scannerMessages.en, vars?: Record<string, string | number>) =>
  translate(scannerMessages, key, vars);

/** Where a scan counts stock: a location of a store with several, else null (one location holds everything). */
export type ScanLocation = Pick<ScannerLocation, "id" | "name"> | null;

export interface ScannedProduct {
  productName: string;
  variantId: string;
  sku: string;
  barcode: string;
  stock: number;
  reserved: number;
  /** The location the scan counts at, and the SKU's on-hand there. */
  location: ScanLocation;
  locationStock: number | null;
  productImage: string | null;
  optionLabel: string | null;
  weight: number | null;
}

export interface ScanResult {
  id: string;
  timestamp: number;
  barcode: string;
  product: {
    name: string;
    variantId: string;
    sku: string;
    image?: string;
    optionLabel?: string;
  } | null;
  action: "add" | "deduct" | "set" | "error";
  quantity: number;
  /** On hand before and after: at `location` when the store has several. */
  oldStock: number;
  newStock: number;
  reason: string;
  /** Where the change happened; an undo reverses it there. */
  location?: ScanLocation;
  undoError?: string;
  /**
   * A purchase order or transfer receipt (Receive mode): booked on its
   * document, so it is never undone here; `title` names the supplier or route.
   */
  receipt?: { title: string | null };
}

interface ScannerAppProps {
  token: string | null;
}

function playBeep(type: "success" | "error" | "scan") {
  try {
    const ctx = new AudioContext();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.connect(gain);
    gain.connect(ctx.destination);
    gain.gain.value = 0.15;

    if (type === "success") {
      osc.frequency.value = 880;
      osc.start();
      setTimeout(() => osc.stop(), 100);
      setTimeout(() => {
        const osc2 = ctx.createOscillator();
        const gain2 = ctx.createGain();
        osc2.connect(gain2);
        gain2.connect(ctx.destination);
        gain2.gain.value = 0.15;
        osc2.frequency.value = 1100;
        osc2.start();
        setTimeout(() => {
          osc2.stop();
          void ctx.close();
        }, 100);
      }, 120);
    } else if (type === "error") {
      osc.frequency.value = 220;
      osc.start();
      setTimeout(() => {
        osc.stop();
        void ctx.close();
      }, 300);
    } else {
      osc.frequency.value = 660;
      osc.start();
      setTimeout(() => {
        osc.stop();
        void ctx.close();
      }, 80);
    }
  } catch {
    // Audio not available
  }
}

const resultProduct = (product: ScannedProduct): ScanResult["product"] => ({
  name: product.productName,
  variantId: product.variantId,
  sku: product.sku,
  image: product.productImage ?? undefined,
  optionLabel: product.optionLabel ?? undefined,
});

let idCounter = 0;
function nextId(): string {
  return `scan-${Date.now()}-${++idCounter}`;
}

function createInventoryOperationKey(): string {
  return `invop_${crypto.randomUUID()}`;
}

/** Inventory writes are idempotent by operation key, so retry once unless the API rejected them. */
async function withOneRetry<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof AdminApiResponseError && error.status < 500) throw error;
    return operation();
  }
}

const adjustStock = (body: {
  operationKey: string;
  variantId: string;
  adjustment: number;
  reason: string;
}, location: ScanLocation) => withOneRetry(() => apiData(postApiV1AdminInventoryStockAdjust({
  // A store with one location names none: the API uses the default.
  body: { ...body, ...(location ? { locationId: location.id } : {}) },
})));

/** The on-hand a change result reports: the location's when one was named. */
function resultStock(data: { newStock?: unknown; locationNewStock?: unknown }, location: ScanLocation): number | null {
  const value = location ? data.locationNewStock : data.newStock;
  return typeof value === "number" ? value : null;
}

/** What the scanner session exchange answers (`<dashboard>/api/scanner-token`, unwrapped). */
interface ScannerSessionAnswer {
  /** False when the device has no live scanner session yet (asked without a token). */
  valid?: boolean;
  adminName?: string;
  /** The staff member's permissions within the scanner ceiling. */
  permissions?: string[];
  /** With a live session: scan times are the store's. */
  store?: StoreFormatting;
}

/** Why the scanner cannot open, as the page explains it. */
type ScannerAccessReason = "linkInvalid" | "signedOut" | "notAllowed";

class ScannerAccessError extends Error {
  constructor(readonly reason: ScannerAccessReason) {
    super(reason);
  }
}

async function exchangeScannerToken(token: string | null): Promise<Response> {
  return fetch(withDashboardBasePath("/api/scanner-token"), token
    ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token }) }
    : undefined);
}

/**
 * Opens the scanner: a QR code's one-time token, else this device's live
 * scanner session, else, for staff signed in to the dashboard on this
 * browser, a scanner session paired from that sign-in (the same check as
 * Settings' QR code: viewing products and adjusting stock).
 */
async function openScannerSession(token: string): Promise<ScannerSessionAnswer> {
  const answer = await exchangeScannerToken(token || null);
  const live = answer.ok ? await answer.json() as ScannerSessionAnswer : null;
  if (live && live.valid !== false) return live;
  if (token) throw new ScannerAccessError("linkInvalid");
  let link: { token: string };
  try {
    link = await apiData(postApiV1AdminAuthScannerLink());
  } catch (error) {
    throw new ScannerAccessError(error instanceof AdminApiResponseError && error.status === 403 ? "notAllowed" : "signedOut");
  }
  const paired = await exchangeScannerToken(link.token);
  if (!paired.ok) throw new ScannerAccessError("linkInvalid");
  return paired.json() as Promise<ScannerSessionAnswer>;
}

export function ScannerApp({ token }: ScannerAppProps) {
  const t = useMessages(scannerMessages);
  // ---- Auth ----
  const [authState, setAuthState] = useState<"verifying" | "error" | "ready">("verifying");
  const [authError, setAuthError] = useState<ScannerAccessReason>("linkInvalid");
  const [adminName, setAdminName] = useState("");
  const sessionStart = useRef(Date.now());
  const undoOperationKeysRef = useRef(new Map<string, string>());
  const verificationRequestRef = useRef<{
    token: string;
    promise: Promise<ScannerSessionAnswer>;
  } | null>(null);
  const [permissions, setPermissions] = useState<ReadonlySet<string>>(new Set());
  // Only the modes this person's role can use (the API refuses the rest).
  const modes = useMemo(() => scannerModes(permissions), [permissions]);

  useEffect(() => {
    if (token === null) return;

    if (verificationRequestRef.current?.token !== token) {
      verificationRequestRef.current = { token, promise: openScannerSession(token) };
    }

    let active = true;
    void verificationRequestRef.current.promise
      .then((data) => {
        if (!active) return;
        setStoreFormatting(data.store);
        setAdminName(data.adminName ?? "");
        setPermissions(new Set(data.permissions ?? []));
        setAuthState("ready");
      })
      .catch((err: unknown) => {
        if (!active) return;
        setAuthState("error");
        setAuthError(err instanceof ScannerAccessError ? err.reason : "linkInvalid");
      });

    return () => {
      active = false;
    };
  }, [token]);

  // ---- Core state ----
  const [chosenMode, setMode] = useState<ScannerMode | null>(null);
  const mode: ScannerMode = chosenMode && modes.includes(chosenMode) ? chosenMode : modes[0] ?? "quick-receive";
  const [history, setHistory] = useState<ScanResult[]>([]);
  const [lastResult, setLastResult] = useState<ScanResult | null>(null);
  const [flash, setFlash] = useState<FlashState | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);

  // Manual mode state
  const [manualProduct, setManualProduct] = useState<ScannedProduct | null>(null);
  const [manualBarcode, setManualBarcode] = useState("");
  // Scans can arrive before the sheet is drawn.
  const manualProductRef = useRef<ScannedProduct | null>(null);
  const showSheet = useCallback((product: ScannedProduct | null) => {
    manualProductRef.current = product;
    setManualProduct(product);
  }, []);

  // Locations: a store with several picks where this device counts (remembered per device).
  const [locations, setLocations] = useState<ScannerLocation[] | null>(null);
  const [locationsFailed, setLocationsFailed] = useState(false);
  const [locationId, setLocationId] = useState<string | null>(null);
  const location = useMemo<ScanLocation>(() => {
    const chosen = (locations?.length ?? 0) > 1 ? locations?.find((candidate) => candidate.id === locationId) : null;
    return chosen ? { id: chosen.id, name: chosen.name } : null;
  }, [locationId, locations]);
  const loadLocations = useCallback(() => {
    setLocationsFailed(false);
    apiData(getApiV1AdminInventoryLocations({ query: { includeArchived: "false" } }))
      .then(({ locations: rows }) => {
        const active = rows
          .filter((row) => row.status === "active")
          .map(({ id, name, isDefault }) => ({ id, name, isDefault }));
        setLocations(active);
        setLocationId(pickScannerLocation(active, readRememberedScannerLocation())?.id ?? null);
      })
      .catch(() => setLocationsFailed(true));
  }, []);
  useEffect(() => {
    if (authState === "ready") loadLocations();
  }, [authState, loadLocations]);
  const chooseLocation = useCallback((id: string) => {
    if (!locations?.some((candidate) => candidate.id === id)) return;
    setLocationId(id);
    rememberScannerLocation(id);
  }, [locations]);

  // Settings
  const [defaultQuantity, setDefaultQuantity] = useState(1);
  const [soundEnabled, setSoundEnabled] = useState(true);
  const [hapticsEnabled, setHapticsEnabled] = useState(true);

  // ---- Haptics ----
  const { trigger: hapticTrigger } = useWebHaptics();
  const hapticRef = useRef(hapticTrigger);
  hapticRef.current = hapticTrigger;

  const haptic = useCallback(
    (type: "success" | "error" | "light" | "warning" | "selection" | "medium") => {
      if (!hapticsEnabled) return;
      hapticRef.current(type);
    },
    [hapticsEnabled],
  );

  const beep = useCallback(
    (type: "success" | "error" | "scan") => {
      if (!soundEnabled) return;
      playBeep(type);
    },
    [soundEnabled],
  );

  // ---- Flash management ----
  const flashTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const showFlash = useCallback((state: FlashState) => {
    // Each scan shows for its own half second, never cut short by the one before.
    clearTimeout(flashTimer.current);
    setFlash(state);
    flashTimer.current = setTimeout(() => setFlash(null), 500);
  }, []);
  useEffect(() => () => clearTimeout(flashTimer.current), []);

  // ---- Receive mode (purchase orders and transfers) ----
  const receiveFeedback = useMemo(() => ({ flash: showFlash, beep, haptic }), [showFlash, beep, haptic]);
  const recordReceipt = useCallback((receipt: { number: string; title: string | null; units: number }) => {
    const entry: ScanResult = {
      id: nextId(),
      timestamp: Date.now(),
      barcode: receipt.number,
      product: { name: tr("receivedEntry", { number: receipt.number }), variantId: "", sku: "" },
      action: "add",
      quantity: receipt.units,
      oldStock: 0,
      newStock: 0,
      reason: "receipt",
      receipt: { title: receipt.title },
    };
    setHistory((prev) => [entry, ...prev].slice(0, 50));
  }, []);
  const receive = useReceiveSession({ locationId: location?.id ?? null, feedback: receiveFeedback, onReceived: recordReceipt });

  // ---- Barcode lookup ----
  const lookupBarcode = useCallback(
    async (code: string, at: ScanLocation): Promise<ScannedProduct | null> => {
      const raw = await apiData(getApiV1AdminInventoryScannerLookup({
        query: { code, ...(at ? { locationId: at.id } : {}) },
      }))
        .catch((error: unknown) => {
          if (isAdminApiNotFoundError(error)) return null;
          throw error;
        });
      if (!raw) return null;
      const v = raw.variant;
      const p = raw.product;
      if (!v || !p) return null;
      return {
        productName: p.name,
        variantId: v.id,
        sku: v.sku ?? "",
        barcode: v.barcode ?? "",
        stock: v.stock ?? 0,
        reserved: v.reservedStock ?? 0,
        location: at,
        locationStock: at ? v.locationOnHand ?? 0 : null,
        productImage: p.imageUrl ?? null,
        optionLabel: v.optionLabel ?? null,
        weight: null,
      } satisfies ScannedProduct;
    },
    [],
  );

  // ---- Results ----
  const record = useCallback((result: ScanResult) => {
    setLastResult(result);
    setHistory((prev) => [result, ...prev].slice(0, 50));
  }, []);
  /** A scan that changed nothing (or may not have), and why. */
  const recordRefusal = useCallback((code: string, reason: string, product: ScannedProduct | null = null) => {
    record({
      id: nextId(),
      timestamp: Date.now(),
      barcode: code,
      product: product ? resultProduct(product) : null,
      action: "error",
      quantity: 0,
      oldStock: 0,
      newStock: 0,
      reason,
    });
    showFlash({ type: "error", barcode: code, ...(product ? { title: product.productName, detail: reason } : { title: reason }) });
    beep("error");
    haptic("error");
  }, [record, showFlash, beep, haptic]);

  // ---- Quick mode: one stock change per scan, shown as done once it is ----
  const quickAdjust = useCallback(
    async (code: string, product: ScannedProduct, quantity: number) => {
      const isAdd = quantity > 0;
      const reason = isAdd ? "Quick Receive" : "Quick Deduct";
      let newStock: number;
      try {
        const data = await adjustStock({
          operationKey: createInventoryOperationKey(),
          variantId: product.variantId,
          adjustment: quantity,
          reason,
        }, product.location);
        newStock = resultStock(data, product.location) ?? (product.locationStock ?? product.stock) + quantity;
      } catch (error) {
        // A bundle holds no stock: say so. Without an answer the change may have been made: never invite a second scan.
        recordRefusal(code, readKitLineRefusal(error)?.message
          ?? (error instanceof AdminApiResponseError && error.status < 500 ? error.message : tr("scanUnanswered")), product);
        return;
      }
      const oldStock = newStock - quantity;
      record({
        id: nextId(),
        timestamp: Date.now(),
        barcode: product.barcode,
        product: resultProduct(product),
        action: isAdd ? "add" : "deduct",
        quantity: Math.abs(quantity),
        oldStock,
        newStock,
        reason,
        location: product.location,
      });
      showFlash({
        type: "success",
        action: tr(isAdd ? "added" : "removed", { count: Math.abs(quantity) }),
        productName: product.productName,
        oldStock,
        newStock,
      });
      beep("success");
      haptic("success");
    },
    [record, recordRefusal, showFlash, beep, haptic],
  );

  // ---- Every scan: the camera, a keyboard scanner, a typed code ----
  const handleScan = useCallback(
    async (code: string) => {
      // The sheet open is another item's count: this scan must not touch it.
      const open = manualProductRef.current;
      if (open) {
        showFlash({ type: "error", barcode: code, title: tr("finishItemFirst"), detail: open.productName });
        beep("error");
        haptic("error");
        return;
      }
      beep("scan");
      let product: ScannedProduct | null;
      try {
        // The location chosen when the code was read is where this scan counts.
        product = await lookupBarcode(code, location);
      } catch (error) {
        recordRefusal(code, error instanceof Error ? error.message : tr("lookupFailed"));
        return;
      }
      if (!product) {
        recordRefusal(code, tr("barcodeNotFound"));
      } else if (mode === "manual") {
        showSheet(product);
        setManualBarcode(code);
        haptic("selection");
        beep("success");
      } else {
        await quickAdjust(code, product, mode === "quick-deduct" ? -defaultQuantity : defaultQuantity);
      }
    },
    [mode, location, lookupBarcode, quickAdjust, defaultQuantity, recordRefusal, showSheet, showFlash, beep, haptic],
  );
  const { scan, waiting } = useScanInput(
    mode === "receive" ? receive.scan : handleScan,
    authState === "ready" && modes.length > 0,
  );

  // ---- Manual mode submit ----
  const handleManualSubmit = useCallback(
    async (opts: {
      variantId: string;
      adjustment: number;
      reason: string;
      isAbsolute: boolean;
      operationKey: string;
      product: ScannedProduct;
    }) => {
      const { variantId, adjustment, reason, isAbsolute, operationKey, product } = opts;
      const at = product.location;
      const scanned = product.locationStock ?? product.stock;

      try {
        const data: { newStock?: unknown; locationNewStock?: unknown } = isAbsolute
          ? await withOneRetry(() => apiData(postApiV1AdminInventoryStockSet({
              // A count is the units at the location being counted.
              body: { variantId, newStock: adjustment, expectedOnHand: scanned, reason, ...(at ? { locationId: at.id } : {}) },
              headers: { "idempotency-key": operationKey },
            })))
          : await adjustStock({ operationKey, variantId, adjustment, reason }, at);
        const newStock = resultStock(data, at) ?? (isAbsolute ? adjustment : scanned + adjustment);
        // A count was taken from the number scanned, or it is refused. Units added or removed stand on what was there
        // when they were applied: a parcel may have left since the scan, and Undo takes back this difference.
        const oldStock = isAbsolute ? scanned : newStock - adjustment;

        const result: ScanResult = {
          id: nextId(),
          timestamp: Date.now(),
          barcode: manualBarcode,
          product: resultProduct(product),
          action: isAbsolute ? "set" : adjustment > 0 ? "add" : "deduct",
          quantity: Math.abs(isAbsolute ? newStock - oldStock : adjustment),
          oldStock,
          newStock,
          reason,
          location: at,
        };

        record(result);

        showFlash({
          type: "success",
          action: isAbsolute
            ? tr("setTo", { count: newStock })
            : tr(adjustment > 0 ? "added" : "removed", { count: Math.abs(adjustment) }),
          productName: product.productName,
          oldStock,
          newStock,
        });
        beep("success");
        haptic("success");

        // Resume camera
        showSheet(null);
      } catch (err) {
        beep("error");
        haptic("error");
        throw err; // Let ManualSheet display the error
      }
    },
    [manualBarcode, record, showSheet, showFlash, beep, haptic],
  );

  // ---- Manual mode cancel ----
  const handleManualCancel = useCallback(() => {
    showSheet(null);
    haptic("light");
  }, [haptic, showSheet]);

  // ---- Undo ----
  const handleUndo = useCallback(
    async (item: ScanResult) => {
      if (!item.product) return;
      const operationKey =
        undoOperationKeysRef.current.get(item.id) ??
        createInventoryOperationKey();
      undoOperationKeysRef.current.set(item.id, operationKey);

      try {
        await adjustStock({
          operationKey,
          variantId: item.product.variantId,
          adjustment: item.oldStock - item.newStock,
          reason: "Undo scanner adjustment",
        }, item.location ?? null);
        undoOperationKeysRef.current.delete(item.id);

        haptic("medium");
        beep("success");

        // Remove undone entry
        setHistory((prev) => prev.filter((h) => h.id !== item.id));

        // Update lastResult if same variant
        if (lastResult?.product?.variantId === item.product.variantId) {
          setLastResult(null);
        }
      } catch {
        setHistory((current) =>
          current.map((historyItem) =>
            historyItem.id === item.id
              ? {
                  ...historyItem,
                  undoError: tr("undoFailed"),
                }
              : historyItem,
          ),
        );
        beep("error");
        haptic("error");
      }
    },
    [lastResult, haptic, beep],
  );

  // ---- Mode switch ----
  const handleModeSwitch = useCallback(
    (newMode: ScannerMode) => {
      setMode(newMode);
      showSheet(null);
      haptic("selection");
      setMenuOpen(false);
    },
    [haptic, showSheet],
  );

  // ---- Auth gates ----
  if (authState === "verifying") {
    return (
      <div className="flex h-dvh items-center justify-center bg-background text-foreground">
        <div className="text-center">
          <div className="mx-auto mb-4 size-8 animate-spin rounded-full border-2 border-muted border-t-foreground" />
          <p className="text-body text-muted-foreground">{t("verifying")}</p>
        </div>
      </div>
    );
  }

  if (authState === "error") {
    return (
      <div className="flex h-dvh items-center justify-center bg-background p-6 text-foreground">
        <div className="max-w-sm text-center">
          <div className="mx-auto mb-4 flex size-16 items-center justify-center rounded-full bg-destructive/10">
            <X className="size-8 text-destructive" />
          </div>
          <h1 className="mb-2 text-heading-md font-semibold">{t(`access_${authError}_title`)}</h1>
          <p className="mb-6 text-body text-muted-foreground">{t(`access_${authError}_body`)}</p>
        </div>
      </div>
    );
  }

  if (modes.length === 0) {
    return (
      <div className="flex h-dvh items-center justify-center bg-background p-6 text-foreground">
        <div className="max-w-sm text-center">
          <h1 className="mb-2 text-heading-md font-semibold">{t("access_noModes_title")}</h1>
          <p className="text-body text-muted-foreground">{t("access_noModes_body")}</p>
        </div>
      </div>
    );
  }

  if (historyOpen) {
    return (
      <>
        {flash ? <ScanFlash flash={flash} /> : null}
        <ScanHistory
          items={history}
          onUndo={(item) => void handleUndo(item)}
          onClear={() => setHistory([])}
          onClose={() => setHistoryOpen(false)}
        />
      </>
    );
  }

  return (
    <div className="flex h-dvh select-none flex-col bg-background text-foreground">
      {flash ? <ScanFlash flash={flash} /> : null}

      <div className="flex shrink-0 items-center justify-between border-b bg-card px-3 py-2">
        <button
          type="button"
          onClick={() => setMenuOpen(!menuOpen)}
          className="flex size-11 items-center justify-center rounded-lg active:bg-accent"
          aria-label={t("menu")}
        >
          <Menu className="size-5" />
        </button>
        <span className="text-body font-semibold">{t("appTitle")}</span>
        <button
          type="button"
          onClick={() => setHistoryOpen(true)}
          className="relative flex size-11 items-center justify-center rounded-lg active:bg-accent"
          aria-label={t("history")}
        >
          <ClipboardList className="size-5" />
          {history.length > 0 ? (
            <span className="absolute -inset-e-1 -top-1 flex h-5 min-w-5 items-center justify-center rounded-full bg-primary px-1 text-body font-medium text-primary-foreground">
              {formatNumber(Math.min(history.length, 9))}{history.length > 9 ? "+" : ""}
            </span>
          ) : null}
        </button>
      </div>

      <div className="flex shrink-0 gap-2 bg-card px-3 py-2">
        {modes.map((key) => (
          <button
            key={key}
            type="button"
            aria-pressed={mode === key}
            onClick={() => handleModeSwitch(key)}
            className={cn(
              "flex h-11 flex-1 items-center justify-center rounded-lg text-body font-semibold",
              mode === key ? "bg-primary text-primary-foreground" : "bg-muted text-muted-foreground active:bg-accent",
            )}
          >
            {t(MODE_LABEL[key])}
          </button>
        ))}
      </div>

      {/* A receipt books at its document's destination: the picker is only needed to choose one. */}
      {location && locations && !(mode === "receive" && receive.receiving) ? (
        <div className="shrink-0 bg-card px-3 pb-2">
          <SearchableSelect
            triggerClassName="w-full"
            ariaLabel={t("location")}
            value={location.id}
            onValueChange={chooseLocation}
            options={locations.map((candidate) => ({
              value: candidate.id,
              label: candidate.isDefault ? t("locationDefault", { name: candidate.name }) : candidate.name,
            }))}
          />
        </div>
      ) : locationsFailed ? (
        <div role="alert" className="flex shrink-0 items-center justify-between gap-2 bg-destructive/10 px-3 py-2 text-body text-destructive">
          <span>{t("locationsFailed")}</span>
          <button type="button" onClick={loadLocations} className="flex h-11 shrink-0 items-center rounded-lg px-3 font-medium active:bg-accent">
            {t("retry")}
          </button>
        </div>
      ) : null}

      {mode === "receive" ? (
        <ReceiveMode session={receive} showDestination={!location && (locations?.length ?? 0) > 1} />
      ) : (
        <>
          <div className="relative min-h-0 flex-1">
            <BarcodeScanner onScan={scan} isActive={!manualProduct} showTorchButton />
          </div>

          <LastScanBar result={lastResult} mode={mode} waiting={waiting} />
        </>
      )}

      {manualProduct ? (
        <ManualSheet
          key={manualProduct.variantId}
          product={manualProduct}
          onSubmit={handleManualSubmit}
          onCancel={handleManualCancel}
          onHaptic={haptic}
        />
      ) : null}

      {menuOpen ? (
        <div className="fixed inset-0 z-40 flex" onClick={() => setMenuOpen(false)}>
          <div
            className="flex h-full w-72 flex-col border-e bg-card"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b p-4">
              <span className="text-body font-semibold">{t("settings")}</span>
              <button
                type="button"
                onClick={() => setMenuOpen(false)}
                aria-label={t("close")}
                className="flex size-11 items-center justify-center rounded-lg active:bg-accent"
              >
                <X className="size-4" />
              </button>
            </div>

            <div className="flex-1 space-y-6 overflow-y-auto p-4">
              <div>
                <p className="mb-2 text-body text-muted-foreground">{t("mode")}</p>
                <p className="text-body font-semibold">{t(MODE_LABEL[mode])}</p>
              </div>

              <div>
                <p className="mb-2 text-body text-muted-foreground">{t("quantityPerScan")}</p>
                <div className="flex gap-2">
                  {[1, 5, 10].map((quantity) => (
                    <button
                      key={quantity}
                      type="button"
                      aria-pressed={defaultQuantity === quantity}
                      onClick={() => setDefaultQuantity(quantity)}
                      className={cn(
                        "flex h-11 w-14 items-center justify-center rounded-lg text-body font-semibold",
                        defaultQuantity === quantity
                          ? "bg-primary text-primary-foreground"
                          : "bg-muted text-muted-foreground active:bg-accent",
                      )}
                    >
                      {formatNumber(quantity)}
                    </button>
                  ))}
                </div>
              </div>

              <div className="flex items-center justify-between rounded-lg bg-muted px-4 py-3">
                <Label htmlFor="scanner-sound" className="flex items-center">
                  {soundEnabled ? <Volume2 className="me-3 size-4" /> : <VolumeOff className="me-3 size-4" />}
                  {t("sound")}
                </Label>
                <Switch id="scanner-sound" checked={soundEnabled} onCheckedChange={setSoundEnabled} />
              </div>
              <div className="flex items-center justify-between rounded-lg bg-muted px-4 py-3">
                <Label htmlFor="scanner-vibration" className="flex items-center">
                  <Smartphone className="me-3 size-4" />
                  {t("vibration")}
                </Label>
                <Switch id="scanner-vibration" checked={hapticsEnabled} onCheckedChange={setHapticsEnabled} />
              </div>
            </div>

            <div className="space-y-2 border-t p-4 text-body text-muted-foreground">
              {adminName ? (
                <div className="flex items-center gap-2">
                  <User className="size-4" />
                  <span>{adminName}</span>
                </div>
              ) : null}
              <div className="flex items-center gap-2">
                <Clock className="size-4" />
                <span>
                  {t("startedAt", { time: formatDateTime(new Date(sessionStart.current), { timeStyle: "short" }) })}
                </span>
              </div>
            </div>
          </div>
          <div className="flex-1" />
        </div>
      ) : null}
    </div>
  );
}
