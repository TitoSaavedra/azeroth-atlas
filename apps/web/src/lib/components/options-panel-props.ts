import type { MapUiState } from "../state/map-state.svelte";

/** Props of the lazily loaded Options panel. Kept apart from the component so the shell can type the import. */
export interface OptionsPanelProps {
  /** The UI state the panel reads and writes. */
  ui: MapUiState;
  /** Whether the sheet is open. */
  open: boolean;
  /** Called when the sheet opens or closes. */
  onOpenChange: (open: boolean) => void;
}
