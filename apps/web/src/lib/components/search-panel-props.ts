import type { SearchResultDto } from "@wowmap/api-client";

/** Props of the lazily loaded Search panel. Kept apart from the component so the shell can type the dynamic import. */
export interface SearchPanelProps {
  /** Whether the search dialog is open. */
  open: boolean;
  /** Called when the search dialog opens or closes. */
  onOpenChange: (open: boolean) => void;
  /** Called when the user chooses a search result to fly to and inspect. */
  onSelectResult: (result: SearchResultDto) => void;
}
