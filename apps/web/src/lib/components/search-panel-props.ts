import type { SearchResultDto } from "@wowmap/api-client";

/** Props of the lazily loaded Search panel. Kept apart from the component so the shell can type the dynamic import. */
export interface SearchPanelProps {
  /** Whether the search dialog is open. */
  open: boolean;
  /** Called when the search dialog opens or closes. */
  onOpenChange: (open: boolean) => void;
  /** Called when the user chooses a search result to fly to and inspect. */
  onSelectResult: (result: SearchResultDto) => void;
  /** Called when the user clicks "Add to route" on a search result. */
  onAddToRoute?: (result: SearchResultDto) => void;
  /** Whether adding more route stops is disabled because the 8-stop limit has been reached. */
  routeStopsFull?: boolean;
  /** Optional initial results used by server-render tests. */
  initialResults?: readonly SearchResultDto[];
}
