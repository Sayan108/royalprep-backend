export type ChapterPlacement = { code: string; paper: 1 | 2; group: string; groupLabel: string; groupOrder: number; chapterOrder: number };
type SyllabusGroup = { id: string; paper: 1 | 2; label: string; chapters: readonly (readonly [string, string])[] };

// Paper, subject and chapter order from the RoyalPrep handover syllabus.
export const syllabus: readonly SyllabusGroup[] = [
  { id: "anatomy", paper: 1, label: "Anatomy", chapters: [
    ["P1-AN-01", "Upper Limb and Breast"],
    ["P1-AN-02", "Lower Limb"],
    ["P1-AN-03", "Abdomen: Wall, Viscera and Vessels"],
    ["P1-AN-04", "Pelvis and Perineum"],
    ["P1-AN-05", "Thorax"],
    ["P1-AN-06", "Head and Neck"],
    ["P1-AN-07", "Brain, Spine and Autonomic Nervous System"],
    ["P1-AN-08", "Embryology"],
    ["P1-AN-09", "Surface Anatomy, Procedures and Imaging"],
  ] },
  { id: "physiology", paper: 1, label: "Physiology", chapters: [
    ["P1-PH-01", "General Physiology and ABG"],
    ["P1-PH-02", "Cardiovascular Physiology"],
    ["P1-PH-03", "Respiratory Physiology"],
    ["P1-PH-04", "Gastrointestinal Physiology"],
    ["P1-PH-05", "Renal Physiology"],
    ["P1-PH-06", "Endocrine Physiology"],
    ["P1-PH-07", "Neurophysiology"],
  ] },
  { id: "pathology", paper: 1, label: "Pathology", chapters: [
    ["P1-PA-01", "General Pathology"],
    ["P1-PA-02", "Systemic Pathology"],
  ] },
  { id: "microbiology", paper: 1, label: "Microbiology", chapters: [
    ["P1-MB-01", "Microbiology"],
  ] },
  { id: "pharmacology", paper: 1, label: "Pharmacology", chapters: [
    ["P1-PC-01", "Applied Pharmacology"],
  ] },
  { id: "statistics", paper: 1, label: "Statistics & audit", chapters: [
    ["P1-ST-01", "Statistics, Data and Audit"],
  ] },
  { id: "periop", paper: 2, label: "Perioperative care", chapters: [
    ["P2-10", "Pre- and Intraoperative Care"],
    ["P2-11", "Postoperative Care"],
    ["P2-12", "Nutrition, Blood Products, Coagulation and VTE"],
    ["P2-13", "Metabolic and Endocrine Disorders in Surgery"],
  ] },
  { id: "principles", paper: 2, label: "Surgical principles, emergencies & oncology", chapters: [
    ["P2-19", "Principles of General Surgery"],
    ["P2-09", "Surgical Emergencies, Oncology, Palliative Care and Lymphoreticular"],
    ["P2-18", "Medicolegal, Ethics and Consent"],
  ] },
  { id: "gi", paper: 2, label: "GI surgery", chapters: [
    ["P2-01A", "Upper GI Surgery"],
    ["P2-01B", "Colorectal Surgery"],
    ["P2-01C", "Hepatobiliary and Pancreatic Surgery"],
  ] },
  { id: "trauma", paper: 2, label: "Trauma & orthopaedics", chapters: [
    ["P2-14", "Trauma: General, Shock, Burns and Wounds"],
    ["P2-15", "Organ-Specific Trauma"],
    ["P2-02", "Orthopaedics"],
  ] },
  { id: "specialties", paper: 2, label: "Surgical specialties", chapters: [
    ["P2-03", "Breast and Endocrine Surgery"],
    ["P2-04", "Vascular Surgery"],
    ["P2-05", "Cardiothoracic Surgery"],
    ["P2-06", "Urology"],
    ["P2-08", "Neurosurgery"],
    ["P2-07B", "ENT, Head and Neck Surgery"],
    ["P2-17", "Paediatric Surgery"],
    ["P2-07", "Skin, Plastic and Reconstructive Surgery"],
    ["P2-20", "Organ Transplantation"],
  ] },
];

const byCode = new Map<string, ChapterPlacement>();
const byTitle = new Map<string, ChapterPlacement>();
const normalize = (value: string) => value.trim().toLowerCase();
for (const [groupOrder, group] of syllabus.entries()) {
  for (const [chapterOrder, [code, title]] of group.chapters.entries()) {
    const placement = { code, paper: group.paper, group: group.id, groupLabel: group.label, groupOrder, chapterOrder };
    byCode.set(normalize(code), placement);
    byTitle.set(normalize(title), placement);
  }
}

export function chapterPlacement(name: string, code?: string): ChapterPlacement | undefined {
  return byCode.get(normalize(code ?? name)) ?? byTitle.get(normalize(name));
}

export const orderedChapters = <T extends Partial<Pick<ChapterPlacement, "groupOrder" | "chapterOrder">>>(entries: T[]) => entries.sort((a, b) =>
  (a.groupOrder ?? Infinity) - (b.groupOrder ?? Infinity) || (a.chapterOrder ?? Infinity) - (b.chapterOrder ?? Infinity),
);

export const chapterSyllabus = syllabus.flatMap(group =>
  Array.from(group.chapters, ([code, title]) => ({ ...chapterPlacement(title, code)!, title })),
);
