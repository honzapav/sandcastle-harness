Every decision you leave to a human (the PR body's `Needs from the reviewer`, an issue comment when you are blocked, a finding answered `not fixed` that ends with the PR waiting for a human) is written as a decision, not a question. The human picks an option; they do not redo the analysis you already did.

- **What and why now**, in one sentence: what is being decided and why it cannot wait.
- **Options**, typically 2 to 4, labelled A, B, C. Each with its pros, its cons and its consequences.
- **Reversibility** of each option: easily reversible, reversible with work (how much, and what kind), or irreversible; and what going back would cost.
- **Recommendation**: the option you pick and why. Always one of the options above.
- For a technical decision, no implementation detail. Describe the consequences instead: first order (what changes right away), second order (what it sets in motion: cost, operations, security, dependencies) and third order (where it leads long term: what it blocks or enables, who maintains it, how it scales).
- Several decisions at once are numbered (1, 2, ...), so the answer can be `1 A, 2 C`.
- A decision with an obvious default, or one that is not the human's to make, you make yourself and only mention in one line.
- Never "what would you like", never options without a recommendation.
