import type { MapDto } from "@wowmap/api-client";
import type { EngineBridge } from "../engine-bridge";
import type { MapUiState } from "../state/map-state.svelte";

/** Props of the lazily loaded Route panel. Kept apart from the component so the shell can type the import. */
export interface RoutePanelProps {
  /** The UI state the panel reads and writes. */
  ui: MapUiState;
  /** Engine bridge used for route overlay commands, leg styles, and coordinate conversion. */
  bridge: EngineBridge;
  /** Imported maps from `GET /api/maps`, used to resolve map names in warnings and errors. */
  maps: readonly MapDto[];
  /** Whether the panel is open. */
  open: boolean;
  /** Called when the panel opens or closes. */
  onOpenChange: (open: boolean) => void;
}
