import type { Person, QcBooking } from "@/lib/schema";

export function recipientProfile(p: Person) {
  return {
    id: p.person_id,
    name: p.name.trim(),
    email: p.linked_user?.trim() || "",
    phone: p.mobile?.trim() || "",
    role: p.role,
    hub: p.hub || "",
  };
}
export type Profile = ReturnType<typeof recipientProfile>;
export type TicketReview = {
  version: string;
  bookedId: string;
  bookedName: string;
  rigs: string[];
  options: Profile[];
  editable: boolean;
};
export function canCorrectRecipient(
  b: QcBooking,
  user: { role: string; email?: string | null; viewOnly?: boolean },
) {
  return (
    !user.viewOnly &&
    (user.role === "admin" ||
      (user.role === "im" && !!b.handover_owner && b.handover_owner === user.email?.trim().toLowerCase()))
  );
}
export function validProfile(p: Profile) {
  return !!p.name && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(p.email);
}
export function recipientVersion(p: Profile, hub: string) {
  return JSON.stringify([p.id, p.name, p.email, p.phone, p.role, p.hub, hub]);
}
