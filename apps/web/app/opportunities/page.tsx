import { OpportunitiesPage } from "./opportunities-page";

export default function Page({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  return <OpportunitiesPage searchParams={searchParams} />;
}
