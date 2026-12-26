import { OpportunitiesPage } from "./opportunities-page";

export const metadata = { title: "Opportunities" };

export default function Page({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  return <OpportunitiesPage searchParams={searchParams} />;
}
