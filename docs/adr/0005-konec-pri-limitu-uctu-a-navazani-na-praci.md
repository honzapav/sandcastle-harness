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
- Takhle skončí, jen dokud má Theme aspoň jednu issue, na které jde pracovat. Když agent zavřel poslední (typicky ve fázi review a oprav) nebo backlog nejde přečíst, `themes` už Theme nevrátí, další run by se nespustil a PR by zůstal draft bez review. Run proto čeká na reset, Slot drží a práci dokončí. Druhá možnost, vracet v `themes --json` i Themes s nedokončeným PR, mění kontrakt i Dispatcher.
- `account-limit` vyžaduje důkaz, že je účet vyčerpaný: stav účtu z proudu událostí, nebo hlášku s limitem předplatného či časem resetu. Samotné 429, „rate limit“ nebo „overloaded“ je vytížené API: účet se odloží na 5, 10, 20, 40, 80 a 160 minut.
- Číslovaný run uloží na záložní větev, co v klonu zbylo, na konci runu a před každým novým založením klonu, i když volání agenta skončilo bez chyby. Když se práce nedá uložit celá, klon zůstane, jak je, a run skončí s `fault: environment` a cestou k práci. `cleanup --orphans` takový klon nemaže, přesune ho do `.sandcastle/runs/kept/<run>`, aby další runy na stroji nestály.
- Záložní větev nese necommitnuté soubory i commity, které na origin chybí. Když soubory worktree uložit nejde (vnořený git adresář, limity), commity se uloží i tak. Proti ADR-0004 se tak čtou i nepushnuté commity agenta a run smí nechat až 50 záložních větví.
- Další run téhož Theme obnoví nejnovější zálohu větve bez ohledu na to, proč vznikla: commity na větev dávky a zbytek jako necommitnuté. Starší zálohu místo ní nikdy nevezme.
- Obsah worktree je to jediné, o čem záloha rozhoduje. Gate, review ani označení PR jako ready na ní nezávisí.
- Obnova nikdy neshodí run. Co koliduje nebo nejde ověřit, zůstane na záložní větvi.
- Zálohu harness smaže, jen když je každá její změna souboru, se stejným obsahem, v commitech větve dávky na origin. Bez důkazu záloha zůstává. Když v klonu nic nezbylo, dostane navrch commit s `Sandcastle-Backup: taken-over` a další run ji už neobnoví.
- Přeskočení review stojí jen na záznamu supervisoru: v runu v paměti, mezi runy na značce podepsané klíčem odvozeným z tajemství webhooku. Bez tajemství, nebo když ho kontejner může přečíst, review proběhne.
- Token GitHub App se vydává vždy s výslovným seznamem práv. Token s právem `workflows` nebo s `actions` jiným než read se zahodí.

## Důsledky

- Dispatcher musí umět `account-limit` a naplánovat Theme znovu po `resumeAt`. Starší Dispatcher vidí run ve stavu `done`. Nejdřív se proto nasazuje Dispatcher (ai-queue-runner #418), pak teprve harness 0.40.0.
- Limit po zavření poslední issue drží Slot dál, u týdenního limitu nejdéle sedm čekání po šesti hodinách. Pak run skončí a PR zůstane draft pro člověka.
- Zálohy bez důkazu na origin a klony v `.sandcastle/runs/kept` přibývají a maže je člověk.
- Agent, který po sobě nechá ve worktree vnořené repo nebo soubory nad limity, run ukončí.
- App smí dostat další práva pro jiné procesy, aniž by je dostal agent.
- Repo bez `webhook` platí review při každém startu.
- V host módu se nic neobnovuje, worktree zůstává na stroji.
