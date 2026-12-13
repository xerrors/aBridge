/** A view can be understood without retaining a previous tool result. */
export type BrowserObservationView = "preview" | "snapshot" | "changes" | "unchanged";
type BrowserChange = "added" | "updated" | "moved";

/** Region ids describe context within one observation. They never authorize input. */
export interface BrowserRegion {
  id: string;
  role: string;
  name: string;
  parent?: string;
  change?: BrowserChange;
}

export interface BrowserElement {
  element_ref: string;
  role: string;
  name: string;
  region?: string;
  change?: BrowserChange;
  description?: string;
  accessible_name?: string;
  available_actions?: readonly ("press" | "scroll")[];
  bounds?: { x: number; y: number; width: number; height: number };
  value?: string;
  read_only?: boolean;
  native_select?: boolean;
  input_type?: string;
  field_name?: string;
  url?: string;
  target?: string;
  url_truncated?: boolean;
  checked?: boolean | "mixed";
  expanded?: boolean | "mixed";
  selected?: boolean | "mixed";
  disabled?: boolean | "mixed";
  focused?: boolean;
  invalid?: boolean;
  required?: boolean;
}

export interface BrowserObservation {
  observation_id: string;
  view: BrowserObservationView;
  regions?: BrowserRegion[];
  elements: BrowserElement[];
  removed_count?: number;
  text: string;
  elements_total: number;
  elements_returned: number;
  element_offset: number;
  next_element_offset?: number;
  truncated: boolean;
  text_truncated: boolean;
}
