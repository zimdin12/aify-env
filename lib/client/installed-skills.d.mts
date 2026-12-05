export function skillDirectory(value: unknown): string | null;

export function readInstalledSkillPlacements(query: { readonly home: string }): ReadonlyArray<{
  readonly service: string;
  readonly client: string;
  readonly destination: string;
  readonly revision: string;
}> | null;

export function verifyPlacement(query: {
  readonly home: string;
  readonly service: string;
  readonly skill: string;
  readonly harness: string;
}): { readonly state: "placed" | "changed" | "absent"; readonly reason: string };
