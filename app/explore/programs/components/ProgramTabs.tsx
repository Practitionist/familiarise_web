"use client";

import { memo } from "react";

import { PickerTabs } from "@/components/marketing/PickerTabs";
import type { ProgramType } from "@/lib/explore/programs";

interface ProgramTabsProps {
  activeTab: ProgramType;
  onTabChange: (tab: ProgramType) => void;
}

const TABS: { value: ProgramType; label: string }[] = [
  { value: "all", label: "All" },
  { value: "class", label: "Classes" },
  { value: "webinar", label: "Webinars" },
];

function ProgramTabsImpl({ activeTab, onTabChange }: ProgramTabsProps) {
  return (
    <PickerTabs
      label="Program type"
      options={TABS.map((tab) => tab.label)}
      selected={TABS.findIndex((tab) => tab.value === activeTab)}
      onSelect={(i) => onTabChange(TABS[i].value)}
      className="flex flex-wrap gap-2"
      optionClassName="min-h-12 rounded-full border-2 border-page-deep px-5 py-2 text-center font-semibold"
      selectedClassName="bg-page-deep text-white"
    />
  );
}

const ProgramTabs = memo(ProgramTabsImpl);
export default ProgramTabs;
