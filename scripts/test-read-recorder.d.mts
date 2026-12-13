export interface RunState {
  commit: string;
  dirty: string[];
}
export function runState(): RunState | undefined;
