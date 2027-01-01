import { analyticsData, analyticsDetails, groupBy, type AnalyticsFilter } from "@/app/qc-tracker/analytics-data";
import { ticketOverview, type MetricKey } from "@/app/qc-tracker/analytics-overview";
import { cycleTimes } from "@/app/qc-tracker/cycle-times";
import { durationMinutes as duration } from "@/lib/duration";
import { bookingSheet, businessOf, isLateFo, KIT_PER_RIG, LATE_FO_GRACE_MIN, measuredStart, trackerStats } from "@/lib/qc-tracker";
import type { Hub, QcBooking } from "@/lib/schema";
import { istDay } from "@/lib/time";
import { buildXlsxAsync, type SheetData } from "@/lib/xlsx";

const stamp = (v:string) => v ? {date:new Date(v)} : "";
const day = (b:QcBooking) => istDay(Date.parse(b.report_at));

export async function analyticsWorkbook(rows:QcBooking[], hubs:Hub[], filters:AnalyticsFilter, team:string, now:number) {
  const {shown,live,st,lateRows,flagged} = analyticsData(rows,filters,now);
  const {current,prior,cities,previous,cutoff} = ticketOverview(rows,shown,hubs,filters,now);
  const {both,late} = current;
  const rate = (n:number,base:number) => base ? 100*n/base : null;
  const rounded = (n:number|null) => n === null ? null : Math.round(n*10)/10;
  const delta = (a:number|null,b:number|null) => a === null || b === null ? null : rounded(a-b);
  const metric = (name:string,key:MetricKey) => {
    const base = current.total - (key === 'late' ? current.cancelled : 0);
    const wasBase = prior.total - (key === 'late' ? prior.cancelled : 0);
    const value = rate(current[key],base), before = rate(prior[key],wasBase);
    return [name,current[key],base,rounded(value),prior[key],wasBase,rounded(before),delta(value,before)];
  };
  const breakdown = (name:string,n:number) => [name,n,late,rounded(rate(n,late))];
  const details = analyticsDetails(live,team);
  const times = cycleTimes(live);
  const names = new Map(hubs.map(h=>[h.hub_id,h.name]));
  const location = (b:QcBooking) => names.get(b.hub) ?? b.hub;
  const groups = (name:string, heading:string, by:(b:QcBooking)=>string):SheetData => {
    const list = groupBy(shown,by);
    if (by === day) list.sort(([a],[b])=>b.localeCompare(a));
    return {
      name, header:[heading,"Bookings","Rigs","Issued","Late FO","No-show","Late booking","Cancelled","Avg ready","Avg FO wait"],
      rows:list.map(([label,bookings])=>{
        const s = trackerStats(bookings,now,"seconds");
        return [label,s.bookings,s.rigs,s.issued,s.lateFos,s.noShows,s.lateBookings,s.cancelled,duration(s.avgPrep),duration(s.avgWait)];
      }),
    };
  };
  const phases = [
    ["Booking lead",times.lead], ["Rig preparation",times.wait], ["FO waiting for rigs",times.prep],
    ["Wait for handover",times.pickup], ["Asset issue",times.issue], ["FO clear out",times.clear],
    ["FO arrival to issue",times.checkout],
  ] as const;
  const equipment = Object.values(details.days);
  return buildXlsxAsync([
    {
      name:"Ticket summary", header:["Metric","Value","Out of","Rate (%)","Previous count","Previous base","Previous rate (%)","Change (pts)"], rows:[
        ["From date (IST)",filters.from],["To date (IST)",filters.to],["FO name or phone",filters.fo || "All"],
        ["Ops in-charge",filters.ops || "All"],["Location",names.get(filters.hub) ?? (filters.hub || "All")],
        ["Process violations team",team || "All"],["Total tickets",st.bookings],
        ["Previous from (IST)",previous.from],["Previous to (IST)",previous.to],["Comparison cutoff (IST)",cutoff || "Full period"],
        metric("Completed","completed"),metric("No-shows","no_show"),metric("Cancelled","cancelled"),
        ["Still open",current.open],["On leave",current.leave],metric("Late tickets","late"),
        breakdown("Late bookings",current.lateBooking),breakdown(`FO arrivals over ${LATE_FO_GRACE_MIN} min late`,current.lateFo),
        breakdown("Both late",both),["Late ticket rate","Out of non-cancelled tickets; each late ticket counts once."],
        ["Issued",st.issued],["Rigs booked",st.rigs],["Rigs ready on arrival",times.readyOnArrival],
        ["Flagged FOs period","Last 7 days through "+istDay(now)+" (IST)"],
      ],
    },
    bookingSheet([...shown].sort((a,b)=>Date.parse(a.report_at)-Date.parse(b.report_at)),hubs,now),
    {name:"Cycle times",header:["Stage","Tickets","Average","Median","90th percentile"],
      rows:phases.map(([name,m])=>[name,m.count,duration(m.average),duration(m.median),duration(m.p90)])},
    {name:"Late FOs",header:["Booking","Date (IST)","Business","FO","Phone","Ops in-charge","Location","Scheduled","Reported","Delay","Beyond grace","Late reason"],
      rows:lateRows.map(({b,delay})=>[b.booking_id,day(b),businessOf(b),b.fo_name,b.fo_phone,b.created_by_name,location(b),stamp(b.report_at),stamp(b.reported_at),duration(delay),isLateFo(b)?"Yes":"No",b.late_comment])},
    {name:"Flagged FOs - last 7 days",header:["FO","Times late","Avg delay","Ops in-charge"],
      rows:flagged.map(r=>[r.name,r.times,duration(r.avg),r.ops])},
    {name:"Repeat lateness",header:["FO","Ops in-charge","Rigs","Late rigs","Late rate (%)","Avg delay","Worst delay"],
      rows:details.repeat.map(r=>[r.name,r.ops,r.rigs,r.lateRigs,r.rate,duration(r.avg),duration(r.worst)])},
    {name:"Process violations",header:["Date (IST)","Team","Person","What went wrong","FO"],
      rows:details.vShown.map(v=>[istDay(Date.parse(v.at)),v.team,v.person,v.what,v.fo])},
    {name:"Hourly FO wait",header:["Arrival hour (IST)","Average wait","Timed visits / arrivals"],
      rows:details.peak.map(p=>[p.label,duration(p.value),p.detail])},
    {name:"Late allocations",header:["Booking","Date (IST)","Ops person","FO","Allocated at"],
      rows:details.lateAlloc.map(b=>[b.booking_id,day(b),b.created_by_name,b.fo_name,stamp(b.created_at)])},
    {name:"Late allocations by Ops",header:["Ops person","Late allocations","Total allocations","Late (%)"],
      rows:details.opsRows.map(([name,o])=>[name,o.late,o.total,Math.round(100*o.late/o.total)])},
    {name:"IM time analysis",header:["Metric","Average","Fastest","Slowest","Tickets"],
      rows:details.imMetrics.map(([label,m])=>[label,duration(m.avg),duration(m.min),duration(m.max),m.n])},
    {name:"By IM person",header:["IM person","Avg handover to issue","Issues timed","Avg issue to clear out","Clear outs timed"],
      rows:details.imRows.map(([name,p])=>[name,duration(details.mean(p.hi)),p.hi.length,duration(details.mean(p.ic)),p.ic.length])},
    {name:"IM times by ticket",header:["Booking","Date (IST)","FO","Handover started","Issued","Handover to issue","FO clear out","Issue to clear out"],
      rows:details.tickets.map(({b,hi,ic})=>[b.booking_id,day(b),b.fo_name,stamp(measuredStart(b)),stamp(b.issued_at),duration(hi),stamp(b.exit_at),duration(ic)])},
    {name:"Equipment",header:["Item","Planned","Issued"],
      rows:["Rigs",...KIT_PER_RIG.map(k=>k.name)].map((name,i)=>[name,equipment.reduce((n,d)=>n+d.planned[i],0),equipment.reduce((n,d)=>n+d.issued[i],0)])},
    groups("By Ops","Ops in-charge",b=>b.created_by_name),
    groups("By location","Location",location),
    groups("By day","Reporting day (IST)",day),
    {name:"City performance",header:["Rank","City","Completed","Tickets","Completion rate (%)","Previous rate (%)","Change (pts)"],
      rows:cities.map(c=>[filters.hub ? "" : cities.findIndex(o=>o.value===c.value)+1,c.name,c.done,c.total,rounded(c.value),rounded(c.before),delta(c.value,c.before)])},
  ]);
}
