import { OpportunitiesPage } from "../opportunities-page";

export const metadata = { title: "Opportunities" };

export default async function Page({
  params,
  searchParams,
}: {
  params: Promise<{ opportunityId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  return (
    <OpportunitiesPage
      searchParams={searchParams}
      opportunityId={(await params).opportunityId}
    />
  );
}
