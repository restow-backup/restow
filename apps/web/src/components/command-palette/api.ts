import { apiFetch } from "@/lib/api";

/**
 * The palette's search across tenants (api features/search, docs/GLOBAL-SEARCH.md S1): protected
 * objects and machines of every tenant the provider admin may enter. Provider admins only.
 */

export interface PaletteObjectHit {
  tenantId: string;
  tenantName: string;
  id: string;
  kind: "mailbox" | "onedrive" | "imap" | "site" | "group";
  displayName: string | null;
  email: string | null;
  externalId: string;
  sourceName: string;
}

export interface PaletteMachineHit {
  tenantId: string;
  tenantName: string;
  id: string;
  hostname: string;
  displayName: string | null;
  revoked: boolean;
}

export interface PaletteSearchResult {
  objects: PaletteObjectHit[];
  machines: PaletteMachineHit[];
}

export function fetchPaletteSearch(search: string): Promise<PaletteSearchResult> {
  const params = new URLSearchParams({ q: search });
  return apiFetch<PaletteSearchResult>(`/search/palette?${params.toString()}`);
}
