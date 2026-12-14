export function cpuMs(work: () => unknown): Promise<number>;
export function leastCpuMs(work: () => unknown, runs?: number): Promise<number>;
export function growthRatio(work: (size: number) => unknown, size: number, options?: { floorMs?: number }): Promise<{ ratio: number; message: string }>;
export const GROWTH_LIMIT: number;
