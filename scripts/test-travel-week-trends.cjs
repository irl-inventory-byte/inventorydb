// node --import tsx scripts/test-travel-week-trends.cjs
const assert = require("node:assert/strict");
const { createElement } = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
require.extensions[".css"] = m => m.exports = {};
require.cache[require.resolve("next/navigation")] = {exports:{useRouter:()=>({})}};
require.cache[require.resolve("next/link")] = {exports:"a"};
const TravelDashboard = require("../src/app/travel/TravelDashboard").default;

const trip = (date, amount, mode = "Cab", by = "Desk") => ({
  date, amount, mode, by, from:"BLR", to:"PUN", ts:"Travel", paid:"MMT Wallet", roles:["ifo"],
});
const rows = [
  trip("2026-11-30",98888), trip("2026-12-01",250), trip("2026-12-07",350),
  trip("2026-12-08",1),
  trip("2026-12-14",99999), trip("2026-12-15",500), trip("2026-12-21",8000,"Flight"),
  trip("2026-12-22",600), trip("2026-12-27",700,"Cab","Other"),
  trip("2026-12-28",3000), trip("2026-12-28",1000,"Flight"), trip("2026-12-29",400,"Cab","Other"),
];
const render = (options={}) => renderToStaticMarkup(createElement(TravelDashboard,{
  rows, today:"2026-12-29", activeCities:["Pune"], readAt:0, undated:[], fullAccess:true, initialBy:"", initialRole:"",
  initialMode:"", initialPay:"", initialCity:"", initialFrom:"", initialTo:"", ...options,
}));
const charts = html => [...html.matchAll(/role="img" aria-label="((?:D-|Week )[^"]+)"/g)].map(m=>m[1]);
const html = render();
assert.match(html,/Weekly trend · 22 Dec – 28 Dec 2026/);
assert.match(html,/Weekly spend · 1 Dec – 28 Dec 2026/);
assert.match(html,/₹5,300 · 4 trips · D = 29 Dec IST/);
const [current,weekly] = charts(html);
assert.deepEqual(current.match(/D-\d+/g),["D-7","D-6","D-5","D-4","D-3","D-2","D-1"]);
assert.deepEqual(weekly.match(/Week \d/g),["Week 1","Week 2","Week 3","Week 4"]);
assert.match(current,/D-1, 28 Dec, 2 trips: ₹4,000 \(Flight ₹1,000 · Cab ₹3,000/);
assert.match(current,/D-7, 22 Dec, 1 trip: ₹600/);
assert.match(weekly,/Week 1, 1 Dec – 7 Dec 2026, 2 trips: ₹600/);
assert.match(weekly,/Week 2, 8 Dec – 14 Dec 2026, 2 trips: ₹1,00,000/);
assert.match(weekly,/Week 3, 15 Dec – 21 Dec 2026, 2 trips: ₹8,500/);
assert.match(weekly,/Week 4, 22 Dec – 28 Dec 2026, 4 trips: ₹5,300 \(Flight ₹1,000 · Cab ₹4,300/);
assert.doesNotMatch(current+weekly,/98,888|29 Dec/);
assert.deepEqual(charts(render({rows:rows.slice(0,-1)})),[current,weekly]);
const [filtered,prior] = charts(render({initialMode:"cab", initialBy:"Desk", initialCity:"Pune (PUN)", initialRole:"ifo", initialPay:"wallet"}));
assert.match(filtered,/D-1, 28 Dec, 1 trip: ₹3,000/);
assert.match(filtered,/D-2, 27 Dec, 0 trips: ₹0/);
assert.match(prior,/Week 3, 15 Dec – 21 Dec 2026, 1 trip: ₹500/);
assert.match(prior,/Week 4, 22 Dec – 28 Dec 2026, 2 trips: ₹3,600/);
const [selected,earlier] = charts(render({initialFrom:"2026-12-27",initialTo:"2026-12-27"}));
assert.match(selected,/D-1, 27 Dec, 1 trip: ₹700/);
assert.match(earlier,/Week 4, 21 Dec – 27 Dec 2026, 3 trips: ₹9,300/);
const newYear = render({today:"2027-01-04"});
assert.match(newYear,/Weekly trend · 28 Dec 2026 – 3 Jan 2027/);
assert.match(charts(newYear)[0],/D-1, 3 Jan: No data available/);
assert.match(charts(newYear)[1],/Week 4, 28 Dec 2026 – 3 Jan 2027, 3 trips \(partial\): ₹4,400/);
const sparse = charts(render({rows:rows.slice(-3)}))[1];
assert.match(sparse,/Week 1, 1 Dec – 7 Dec 2026: No data available/);

// Render the same dashboard with the selected comparison tab.
const React = require("react");
const useState = React.useState;
function comparison(tab, options) {
  React.useState = initial => useState(initial === "weeks" ? tab : initial);
  try { return render(options); } finally { React.useState = useState; }
}
const weekdays = options => comparison("week",options);
const month = options => comparison("month",options);
const todayView = weekdays({initialFrom:"2026-12-29", initialTo:"2026-12-29"});
assert.match(todayView,/Spend by weekday · 23 Dec – 29 Dec 2026/);
assert.match(todayView,/Mon, 28 Dec, 2 trips: ₹4,000/);
assert.match(todayView,/Tue, 29 Dec, 1 trip: ₹400/);
assert.match(todayView,/Wed, 23 Dec, 0 trips: ₹0/);
assert.doesNotMatch(todayView,/Tue, 22 Dec/);
assert.match(todayView,/\/api\/travel\?from=2026-12-29&amp;to=2026-12-29/);
assert.equal(charts(todayView)[0],current);
const cabWeek = weekdays({initialMode:"cab",initialBy:"Desk"});
assert.match(cabWeek,/Mon, 28 Dec, 1 trip: ₹3,000/);
assert.match(cabWeek,/Tue, 29 Dec, 0 trips: ₹0/);
const past = weekdays({initialFrom:"2026-12-28",initialTo:"2026-12-28"});
assert.match(past,/Spend by weekday · 28 Dec – 28 Dec 2026/);
assert.match(past,/Mon \(2\)/);
assert.match(past,/Sun \(0\)/);
const range = weekdays({initialFrom:"2026-12-28",initialTo:"2026-12-29"});
assert.match(range,/Sun \(0\)/);
assert.match(range,/Tue \(1\)/);
assert.doesNotMatch(weekdays({rows:rows.slice(0,-1)}),/Today and the previous six days/);
console.log("By Weekday: today only, prior six days, filters, export dates and custom ranges passed");
const mtd = month();
assert.match(mtd,/Spend by day of month · 1 Dec – 29 Dec 2026/);
assert.match(mtd,/title="1 Dec, 1 trip: ₹250 /);
assert.match(mtd,/title="28 Dec, 2 trips: ₹4,000 /);
assert.match(mtd,/title="29 Dec, 1 trip: ₹400 /);
assert.doesNotMatch(mtd,/title="30 (Dec|Nov),/);
assert.match(mtd,/\/api\/travel\?from=2026-12-29&amp;to=2026-12-29/);
assert.equal(charts(mtd)[0],current);
assert.match(month({initialMode:"cab", initialBy:"Desk"}),/title="28 Dec, 1 trip: ₹3,000 /);
const monthEnd = month({today:"2026-12-31", rows:[...rows,trip("2026-12-31",101)]});
assert.match(monthEnd,/title="1 Dec, 1 trip: ₹250 /);
assert.match(monthEnd,/title="31 Dec, 1 trip: ₹101 /);
const january = month({today:"2027-01-01", rows:[...rows,trip("2027-01-01",200)]});
assert.match(january,/title="1 Jan, 1 trip: ₹200 /);
assert.doesNotMatch(january,/title="2 Jan,/);
for (const initialTo of ["2026-12-28","2026-12-29"]) {
  const custom = month({initialFrom:"2026-12-28",initialTo});
  assert.match(custom,/title="Day 1, 0 trips: ₹0 /);
  assert.match(custom,/title="Day 28, 2 trips: ₹4,000 /);
}
console.log("By Day of Month: today only, filters, month boundaries and selected ranges passed");
console.log("Travel trends: D-7 to D-1, four weekly totals, historical filters, partial weeks and year boundary passed");
