"use client";

import { memo } from "react";

import { rowLayout } from "@/lib/explore/shelves";
import type { IExpertCardData } from "@/types/expert";
import ExpertRow from "./ExpertRow";
import DomainGrid from "./DomainGrid";
import type { SortOption } from "./SearchBar";
import type { IExpertsMetaData } from "../utils";

interface StaticTopRowsProps {
  metadata: IExpertsMetaData | null;
  trendingExperts: IExpertCardData[];
  newestExperts: IExpertCardData[];
  onSeeAllSort: (sort: SortOption) => void;
  onDomainSelect: (domainId: string) => void;
}

/**
 * Recently reviewed, Newly joined and the field tiles. Takes only server data
 * and stable callbacks, so changing a filter never re-renders it.
 */
function StaticTopRowsImpl({
  metadata,
  trendingExperts,
  newestExperts,
  onSeeAllSort,
  onDomainSelect,
}: Readonly<StaticTopRowsProps>) {
  const trending = rowLayout(trendingExperts.length);
  const newest = rowLayout(newestExperts.length);
  return (
    <>
      {trending !== "none" && (
        <ExpertRow
          title="Recently reviewed"
          label="Recently reviewed experts"
          intro="People whose learners wrote in lately."
          experts={trendingExperts}
          badge="trending"
          layout={trending}
          onSeeAll={() => onSeeAllSort("trending")}
        />
      )}
      {newest !== "none" && (
        <ExpertRow
          title="Newly joined"
          label="Newly joined experts"
          experts={newestExperts}
          badge="new"
          layout={newest}
          onSeeAll={() => onSeeAllSort("newest")}
        />
      )}
      {metadata?.expertMetadata?.expertsByDomain && (
        <DomainGrid
          domains={metadata.expertMetadata.expertsByDomain}
          onDomainSelect={onDomainSelect}
        />
      )}
    </>
  );
}

const StaticTopRows = memo(StaticTopRowsImpl);
export default StaticTopRows;
