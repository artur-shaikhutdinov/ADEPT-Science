/** The option that a `<select>` has: its event gives a string. */
export const optionOf = <T extends string>(options: readonly T[], value: string): T =>
  options.find(option => option === value) ?? options[0];
