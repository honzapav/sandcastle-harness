# ADR-0005: Číslovaný run při limitu účtů skončí a další run naváže na jeho práci

Stav: přijat
Datum: 2026-12-21

## Kontext

Číslovaný run, kterému došly všechny účty Claude, čekal na reset v držení Slotu stroje, asi 30 % času měřených runů. Cloudový stroj se po runu smaže, takže práce, která není na origin, s ním zmizí. Větve `sandcastle-wip/…` může na origin zapsat každý, kdo má právo push, a agent má na GitHubu stejnou identitu jako reviewer.

Zvažované možnosti pro limit:

- Čekat jako dosud. Slot stojí i hodiny.
- Skončit jako `failed`. Dispatcher by limit počítal jako chybu a Theme by čekal na člověka.
- Skončit s vlastním výsledkem a časem, kdy má smysl pokračovat.

Zvažované možnosti pro záznam o dokončeném review:

- Review na GitHubu podle autora. Agent si ho může napsat sám.
- Soubor na stroji. S cloudovým strojem zmizí.
- Podepsaná značka v komentáři PR.

## Rozhodnutí

- Když je nejbližší reset dál než `accountWaitMinutes` (15), číslovaný run uloží práci, skončí s `state: "done"`, `outcome: "account-limit"`, `resumeAt` a `fault: null` a uvolní Slot. Issues neblokuje a draft PR nechá otevřený. Interaktivní loop čeká.
- Záložní větev nese necommitnuté soubory i commity, které na origin chybí. Další run téhož Theme obnoví jen zálohu s trailerem `Sandcastle-Backup: account-limit`, commity na větev dávky a zbytek jako necommitnuté.
- Trailer rozhoduje jen o tom, co leží v pracovním stromu. Gate, review ani označení PR jako ready na něm nezávisí.
- Obnova nikdy neshodí run. Co koliduje nebo nejde ověřit, zůstane na záložní větvi. Tu harness smaže, až když je práce na origin ve větvi dávky.
- Přeskočení review stojí jen na záznamu supervisoru: v runu v paměti, mezi runy na značce podepsané klíčem odvozeným z tajemství webhooku. Bez tajemství, nebo když ho kontejner může přečíst, review proběhne.
- Token GitHub App se vydává vždy s výslovným seznamem práv. Token s právem `workflows` nebo s `actions` jiným než read se zahodí.

## Důsledky

- Dispatcher musí umět `account-limit` a naplánovat Theme znovu po `resumeAt`. Starší Dispatcher vidí run ve stavu `done`.
- App smí dostat další práva pro jiné procesy, aniž by je dostal agent.
- Repo bez `webhook` platí review při každém startu.
- V host módu se nic neobnovuje, worktree zůstává na stroji.
