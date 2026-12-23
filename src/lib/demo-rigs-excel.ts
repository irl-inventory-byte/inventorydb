import { demoRigQcLabel } from "./labels";
import { cleanDemoRigFilters, type DemoRigFilters, type DemoRigRow } from "./rsm";
import { formatIst } from "./time";
import { buildXlsx } from "./xlsx";

/**
 * The Demo rigs page's Excel download (/api/demo-rigs): the link the page builds from its filters, the
 * filters the download reads back, and the workbook itself. Kept here so scripts/test-demo-rigs-excel.mts
 * can check them without a login or a database.
 */

const FILTER_KEYS = ["rsm", "city", "state", "qc", "q"] as const;

/** The page's "Download Excel" link: the same filters, empty ones left out. */
export function demoRigsExcelHref(filters: DemoRigFilters): string {
  return `/api/demo-rigs?${new URLSearchParams(FILTER_KEYS.filter((k) => filters[k]).map((k) => [k, filters[k]]))}`;
}

/**
 * The filters the download reads from its link (missing ones are empty: no filter). An unknown state or QC
 * value is dropped, as on the page (cleanDemoRigFilters); an RSM or city no demo rig has is dropped when the
 * route filters the rows (filterDemoRigs), also as on the page.
 */
export function demoRigFiltersFrom(sp: URLSearchParams): DemoRigFilters {
  return cleanDemoRigFilters({
    rsm: sp.get("rsm") ?? "",
    city: sp.get("city") ?? "",
    state: sp.get("state") ?? "",
    qc: sp.get("qc") ?? "",
    q: sp.get("q") ?? "",
  }).filters;
}

export const DEMO_RIGS_HEADER = ["Rig", "Brand / Model", "RSM", "City", "State", "Since", "Days held", "Sent by", "QC"];

/** One workbook row per demo rig shown, in the page's order. */
export function demoRigsWorkbook(rows: readonly DemoRigRow[]): Buffer {
  return buildXlsx([
    {
      name: "Demo rigs",
      header: DEMO_RIGS_HEADER,
      rows: rows.map((r) => [
        r.itemId,
        r.brandModel,
        r.rsm,
        r.city,
        r.stateLabel,
        r.since ? formatIst(r.since) : "",
        r.days,
        r.sentBy,
        demoRigQcLabel(r.qc),
      ]),
    },
  ]);
}
