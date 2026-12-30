// Checks the Ops "Upload sheet" helpers: column detection, time/date reading, Maps links, rig split, city → hub.
import assert from "node:assert/strict";
import {
  columnOf, durationText, sheetPicks, uploadStatus, matchFo, hubForCity, icForEmail, icNames, matchIc, istLocal, istMs, latLngIn, parseClock, parseDay, readSheetRows, sameCity, splitRigs,
} from "../src/lib/booking-sheet";
import { parseTable } from "../src/lib/csv";

assert.equal(columnOf("Business name"), "business");
assert.equal(columnOf("Business start time"), "start");
assert.equal(columnOf("Data captain name"), "captain");
assert.equal(columnOf("DC"), "captain");
{
  const fos = [{ name: "Mohammad Sanaulla", mobile: "9876543210" }, { name: "Mohammad Sana Ulla Khan", mobile: "" }, { name: "Vandit Hura", mobile: "" }];
  assert.equal(matchFo("vandit  hura", fos)?.name, "Vandit Hura");
  assert.equal(matchFo("Mohammad sana ulla", fos)?.name, "Mohammad Sanaulla");
  assert.equal(matchFo("+91 98765 43210", fos)?.name, "Mohammad Sanaulla");
  assert.equal(matchFo("Vandit", fos)?.name, "Vandit Hura");
  assert.equal(matchFo("Mohammad", fos), undefined);
}
assert.equal(columnOf("Name"), "business");
{
  const rows = readSheetRows([["Data captain name", "Name of business", "City", "Geo location", "Rigs", "Start time"], ["Mohammad", "Reliance Mart", "Pune", "18.5, 73.8", "2", "09:00"]]);
  assert.equal(rows[0].business, "Reliance Mart");
  assert.equal(rows[0].captain, "Mohammad");
  assert.equal(rows[0].fo, "");
  const rows2 = readSheetRows([["Name", "Business name", "City", "Geo location", "Rigs", "Start time"], ["Mohammad", "Reliance Mart", "Pune", "18.5, 73.8", "2", "09:00"]]);
  assert.equal(rows2[0].business, "Reliance Mart");
}
{
  // A row with only a date (or a date and a note) is skipped.
  const rows = readSheetRows([
    ["Date", "Business name", "City", "Geo location", "Rigs", "Start time", "Note"],
    ["22-12-2026", "Reliance Mart", "Pune", "18.5, 73.8", "2", "09:00", ""],
    ["22-12-2026", "", "", "", "", "", ""],
    ["23-12-2026", "", "", "", "", "", "later"],
  ]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].business, "Reliance Mart");
}
assert.equal(columnOf("Business location"), "location");
assert.equal(columnOf("No. of rigs"), "rigs");
assert.equal(columnOf("City"), "city");
for (const h of ["Geo location", "GEO LOCATION", "Geolocation", "Geo-location", "Geo loc"]) assert.equal(columnOf(h), "location", h);
assert.equal(columnOf("FO"), "fo");
assert.equal(columnOf("IC"), "ic");

assert.equal(parseClock("10:00"), 600);
assert.equal(parseClock("9:30 AM"), 570);
assert.equal(parseClock("9.30 pm"), 21 * 60 + 30);
assert.equal(parseClock("12 am"), 0);
assert.equal(parseClock("10 AM - 6 PM"), 600);
assert.equal(parseClock("1899-12-30T10:15:00+05:30"), 615);
assert.equal(parseClock("0.4166666667"), 600);
assert.equal(parseClock("10"), undefined);
assert.equal(parseClock("abc"), undefined);

assert.equal(parseDay("16/12/2026"), "2026-12-16");
assert.equal(parseDay("2026-12-16T00:00:00+05:30"), "2026-12-16");
assert.equal(parseDay("16-12-26"), "2026-12-16");
assert.equal(parseDay("hello"), undefined);

// Reporting time: business 10:00 − (25 + 75) min = 08:20, and a very early start rolls back to the day before.
assert.equal(istLocal(istMs("2026-12-16", 600) - 100 * 60_000), "2026-12-16T08:20");
assert.equal(istLocal(istMs("2026-12-16", 60) - 100 * 60_000), "2026-12-15T23:20");

assert.deepEqual(latLngIn("12.9784, 77.6408"), [12.9784, 77.6408]);
assert.deepEqual(latLngIn("https://www.google.com/maps/place/X/@12.97,77.64,17z/data=!3d12.9701!4d77.6402"), [12.9701, 77.6402]);
assert.deepEqual(latLngIn("https://maps.google.com/?q=17.41,78.44"), [17.41, 78.44]);
assert.equal(latLngIn("Road No. 1, Banjara Hills"), undefined);

assert.deepEqual(splitRigs(3, 2), [2, 1]);
assert.deepEqual(splitRigs(5, 3), [2, 2, 1]);
assert.deepEqual(splitRigs(0, 2), [0, 0]);
assert.equal(durationText(100), "1h 40m 00s");

assert.ok(sameCity("Bengaluru", "Bangalore"));
assert.ok(sameCity("Manglore", "Mangalore"));
assert.ok(!sameCity("Mangalore", "Bangalore"));
const hubs = [
  { hub_id: "bangalore", name: "Bangalore", city: "Bangalore", active: "true", is_central: "true" },
  { hub_id: "Rig_team_BLR", name: "Rig_team_BLR", city: "Bangalore", active: "true", is_central: "false" },
  { hub_id: "ballari", name: "Ballari", city: "Ballari", active: "false", is_central: "false" },
  { hub_id: "hyderabad", name: "Hyderabad", city: "Hyderabad", active: "true", is_central: "false" },
];
assert.equal(hubForCity(hubs, "Bengaluru")?.hub_id, "bangalore");
assert.equal(hubForCity(hubs, "hyderabad ")?.hub_id, "hyderabad");
assert.equal(hubForCity(hubs, "Ballari"), undefined); // inactive

const csv = 'Business name,City,Location,Rigs,Business start time,FO\n"Sharma Sweets, Indiranagar",Bengaluru,"12.97, 77.64",2,10:00,Ravi\n\n';
const rows = readSheetRows(parseTable(csv));
assert.equal(rows.length, 1);
assert.equal(rows[0].business, "Sharma Sweets, Indiranagar");
assert.equal(rows[0].line, 2);
assert.equal(rows[0].fo, "Ravi");
assert.throws(() => readSheetRows(parseTable("Name,City\nx,y")), /Geo location, Rigs, Business start time/);

const ics = icNames([], []);
assert.ok(ics.includes("Sohan Kamineni") && ics.includes("Damini A"));
assert.equal(matchIc("K  Sohan", ics), "Sohan Kamineni");
assert.equal(matchIc("damini", ics), "Damini A");
assert.equal(matchIc("pvats@ailabs.instawork.com", ics), "Priyanshu Vats");
assert.equal(matchIc("nobody", ics), undefined);
assert.equal(icForEmail("DA@ailabs.instawork.com"), "Damini A");

{
  const header = ["Business name", "City", "Address", "Latitude", "Lng", "Maps link", "Rigs", "Start time"];
  const link = "https://www.google.com/maps/search/?api=1&query=12.98%2C+77.62";
  const rows = readSheetRows([header,
    ["Shop", "BLR", "Address", "12.97", "77.65", link, "2", "10:00"],
    ["Shop", "Bengaluru", "Address", "", "", link, "2", "10:00"],
    ["Shop", "Bangalore", "Whitefield", "", "", "", "2", "10:00"],
  ]);
  assert.deepEqual(latLngIn(rows[0].location), [12.97, 77.65]);
  assert.deepEqual(latLngIn(rows[1].location), [12.98, 77.62]);
  assert.equal(rows[2].location, "Whitefield");
  assert.equal(latLngIn("100% Pure"), undefined);
  assert.equal(latLngIn("91.1, 77.5"), undefined);
  assert.deepEqual(latLngIn("https://www.google.com/maps/dir/12.3,77.1/12.98,77.62/@12.6,77.5"), [12.98, 77.62]);
}


{
  const roster = [{ name: "Mohammed Ali", person_id: "a" }, { name: "Other Person", person_id: "b" }];
  const pick = (label: string) => sheetPicks(label, "", roster, []).foOptions;
  assert.equal(pick("mohammed")[0].value, "a");
  assert.equal(pick("Ali")[0].value, "");
  roster.push({name: "Mohammed Khan", person_id: "c"});
  assert.deepEqual(pick("Mohammed"), [{ label: "Mohammed", value: "", candidates: ["a", "c"] }]);
  assert.deepEqual(pick("Mohammed Ali, Other").map(p => p.value), ["a", "b"]);
  assert.deepEqual(pick(""), []);
}

{
  const preview = (fo: string, ic: string) => ({
    ...sheetPicks(fo, ic, [], []), problems: [], reportLocal: "2099-01-01T09:00", foIds: [], icNames: [],
  });
  const namesOnly = preview("Sheet Officer", "Sheet IC");
  assert.equal(uploadStatus(namesOnly), "need");
  assert.equal(uploadStatus({ ...namesOnly, foConfirmed: true, foIds: ["picked"] }), "ready");
  assert.equal(uploadStatus({ ...namesOnly, reportLocal: "" }), "blocked");
  assert.equal(uploadStatus(preview("", "Sheet IC")), "need");
  assert.equal(uploadStatus(preview("Sheet Officer", "N/A")), "need");
}
console.log("test-booking-sheet: ok");
