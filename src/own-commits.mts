/**
 * Of the commits an agent call reports, the batch's own. Sandcastle lists
 * every commit between the branch's tip before the call and after it, so the
 * agent's merge of mainBranch brings the merge commit and each commit of
 * mainBranch it takes in. None of them is work of the batch or needs a push
 * for the batch to be whole. When git cannot tell, every commit counts.
 */
export function batchOwnCommits(
  run: (args: string[]) => string,
  shas: string[],
  mainBranch: string,
): string[] {
  if (shas.length === 0) return [];
  try {
    const listed = run([
      "rev-list",
      "--no-merges",
      ...shas,
      "--not",
      `refs/remotes/origin/${mainBranch}`,
    ]);
    const own = new Set(listed.split("\n").map((line) => line.trim()));
    return shas.filter((sha) => own.has(sha));
  } catch {
    return shas;
  }
}
