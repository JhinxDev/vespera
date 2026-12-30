/** The word after a number: "1 view", "2 views". */
export const noun = (count: number, word: string) => (count === 1 ? word : `${word}s`);
