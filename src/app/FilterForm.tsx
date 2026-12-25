"use client";

import Form from "next/form";
import { usePathname, useSearchParams } from "next/navigation";
import type { ComponentProps } from "react";

type Props = Omit<ComponentProps<typeof Form>, "action" | "method" | "prefetch"> & { action?: string };

// Read-only URL filters: keep the app mounted and fetch only the new page data.
// Reset uncontrolled fields on Clear, Back and Forward, not on background refresh.
export default function FilterForm({ action, ...props }: Props) {
  const path = usePathname();
  const search = useSearchParams();
  return <Form {...props} key={`${path}?${search}`} action={action ?? path} prefetch={false} />;
}
