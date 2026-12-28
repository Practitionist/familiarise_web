/** The report as a file: the months and the programs, with money only for those who read it. */

export interface MonthPoint {
  month: string;
  spendPaise: number;
  engagementsCount: number;
  overagePaise: number;
  activeLearners: number;
}

export interface ProgramUse {
  programId: string;
  name: string;
  subType: string;
  utilizedPaise: number;
  engagementsUsed: number;
  overageCount: number;
  overagePaise?: number;
}

function cell(value: string): string {
  const isNumeric = /^[+-]?\d+(\.\d+)?$/.test(value.trim());
  // A leading formula character would run in a spreadsheet.
  const safe = !isNumeric && /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return `"${safe.replaceAll('"', '""')}"`;
}

const inr = (paise: number) => (paise / 100).toFixed(2);

export function reportCsv(
  months: MonthPoint[],
  programs: ProgramUse[],
  seesMoney: boolean,
): string {
  const lines = [
    seesMoney
      ? "Section,NameOrMonth,Model,Sessions,ExtraSessionsOrActiveLearners,SpendINR,ExtraINR"
      : "Section,NameOrMonth,Model,Sessions,ExtraSessionsOrActiveLearners",
  ];
  const line = (cells: (string | number)[], money: number[]) =>
    lines.push([...cells, ...(seesMoney ? money.map(inr) : [])].join(","));
  for (const m of months) {
    line(
      ["Monthly", cell(m.month), "", m.engagementsCount, m.activeLearners],
      [m.spendPaise, m.overagePaise],
    );
  }
  for (const p of programs) {
    line(
      [
        "Program",
        cell(p.name),
        cell(p.subType),
        p.engagementsUsed,
        p.overageCount,
      ],
      [p.utilizedPaise, p.overagePaise ?? 0],
    );
  }
  return lines.join("\n");
}
