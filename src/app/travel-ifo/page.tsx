import { redirect } from "next/navigation";

/** Old link: the Travel & IFO tiles now open on the home page as an admin tile group (see ADMIN_GROUPS in ../page.tsx). */
export default function TravelIfoPage() {
  redirect("/?open=travel");
}
