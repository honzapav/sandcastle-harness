# ADR-0002: Plán dávky sestavuje harness, model jen navrhuje pořadí; review loopu se drží vlastního diffu

Stav: přijat
Datum: 2026-12-15

## Kontext

Loop bral témata podle čísla issue: nejdřív rozpracovaná (otevřený PR), pak nejnižší číslo. Urgentní issue s vyšším číslem čekala za celou frontou a člověk neměl jak pořadí ovlivnit jinak než přečíslováním práce. Review v loopu četlo každý PR, který se během běhu otevřel nebo pohnul, tedy i PR lidí a jiných agentů, a opravná kola (výchozí dvě) řešila i nálezy v kódu, který PR neměnil. Když zbylá témata čekala na nesloučený PR, loop skončil jako „complete“ a v Asaně se ukázal jako hotový (issue #116).

Zvažované možnosti pořadí:

- Pořadí určí jen pravidla (štítek, závislosti, stáří). Deterministické a zadarmo, ale nevidí věcné souvislosti, které v issues nejsou zapsané jako závislost.
- Pořadí určí model. Vidí souvislosti, ale štítek `priority` a závislosti by pak platily jen tak, jak je model dodrží.
- Tvrdé podmínky vynucuje harness, model navrhuje pořadí jen tam, kde je nechávají otevřené.

## Rozhodnutí

- Plán dávky se sestavuje před každou volbou tématu ze všech proveditelných témat. Závislosti a štítek `labels.priority` jsou tvrdé podmínky a vynucuje je kód (`src/plan.mts`), ne prompt. Za nimi jde rozpracované téma, návrh modelu, počet issues, které téma odblokuje, a číslo issue.
- Model je samostatná session (`phase=plan`, `plan.model`, výchozí `sonnet`), jen navrhuje a nic nemění. Ptáme se ho, jen když tvrdé podmínky nechají na prvním místě víc kandidátů, a znovu až po změně issues, ze kterých návrh vznikl. Selhání session znamená pořadí podle pravidel, nikdy zastavený loop. `"plan": false` model vypne.
- Běžící téma se kvůli změně plánu nepřerušuje.
- Review v loopu čte jen PR, které loop v dávce sám vytvořil: PR větve tématu a vedlejší PR se štítkem `labels.agent`, jehož commity nesou `commitPrefix` loopu. Přihlášený účet k rozlišení nestačí, pod stejnou GitHub App pracují i jiní agenti.
- Nález mimo diff PR neopravuje nikdo. Zakládá ho harness (ne model) jako issue se štítkem `labels.needsTriage` a klíčem nálezu v těle, podle kterého se nezakládá podruhé.
- `review.maxFixRounds` (dřív `fixRounds`) má výchozí hodnotu 1 a strop 2. Druhé kolo běží jen pro PR s blocking nálezem nebo červeným checkem; „major“ druhé kolo nespouští.
- Když loop končí a zbylá témata čekají na nesloučený PR, pošle událost `needs-human` s výčtem PR místo `complete` a `batch-summary` nese `ok: false` a pole `ceka_na_pr`. Návratový kód zůstává 0 a PR dokončeného tématu se označí jako připravený.
- Kontrakt webhooku se rozšiřuje o pole `plan`, `plan_duvod` a `ceka_na_pr`; nový typ události nevzniká.

## Důsledky

- Štítek `priority` rozhoduje o pořadí okamžitě od další volby tématu; kdo ho smí přidat, rozhoduje o pořadí práce loopu.
- Každá otevřená volba pořadí stojí jednu krátkou session na účtu loopu. U fronty s jedním kandidátem nebo jedním prioritním issue se model nevolá.
- PR lidí a cizích agentů loop nereviduje. Jejich review zůstává na slučovacím průchodu AIQ a na lidech.
- Repo, které dosud spoléhalo na dvě opravná kola, má po aktualizaci jedno; PR s nálezy jdou dřív do slučovacího průchodu. Návrat je `"maxFixRounds": 2`.
- Do repa přibývají issues `needs-triage` z nálezů mimo diff; někdo je musí třídit.
- Přijímač webhooku (asana-github-sync) dnes mapuje `batch-summary` s `ok: false` na stav „Failed“, který je terminální a přepíše „Needs human“ z předchozí události. Úkol skončí v sekci Human input, ale s popiskem Failed, dokud přijímač nezačne číst `ceka_na_pr`.
- Standard review (`docs/standard-review.md`) v tomto repu neleží. Prompt nese jeho shrnutí a ukazuje revizorovi standard a `REVIEW.md` cílového repa z hlavní větve; shrnutí v promptu se musí při změně standardu upravit ručně.

## Co rozhodnutí znovu otevře

- Návrhy modelu se v praxi neliší od pořadí podle pravidel, nebo stojí víc, než přinesou.
- Loop začne zakládat vedlejší PR, které podmínku štítku a prefixu commitů nesplní, a zůstanou bez review.
- Přijímač webhooku dostane vlastní stav pro čekání na sloučení; pak může `batch-summary` nést přesnější výsledek než `ok: false`.
