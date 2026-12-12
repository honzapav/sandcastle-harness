# ADR-0001: Repo se mění jen v interaktivní session

Stav: přijat
Datum: 2026-12-12

## Kontext

Harness rozhoduje o tom, co agent v loopu smí: hranice sandboxu, síťový egress, tajemství, důvěryhodní autoři, zakázané příkazy a šablony instalované do ostatních rep. Loop dosud pracoval i na harnessu samotném (`.sandcastle/` v tomto repu) a `.github/protected-files.json` vyjmenovával cesty, které vyžadují schválení vlastníka; ostatní se slučovalo po zeleném CI a review.

AIQ runner ADR-0015 (`honzapav/ai-queue-runner`, PR #304) zužuje schválení předem na změny pojistek podle krátkého seznamu cest. U runneru a harnessu ale pojistku od pomocného kódu výčtem cest oddělit nejde.

Zvažované možnosti:

- Nechat seznam cest a loop na harnessu. Změna mimo seznam, která pojistku ovlivní nepřímo, se sloučí bez vlastníka.
- Rozšiřovat seznam o další moduly. Seznam je třeba udržovat s každým novým modulem a chyba v něm se pozná až zpětně.
- Každá změna ke schválení a žádná práce agentů bez vlastníka u session.

## Rozhodnutí

Rozhodnutí vlastníka z 12. 12. 2026, společné pro `honzapav/ai-queue-runner` a `honzapav/sandcastle-harness`:

- Repo se mění jen v interaktivní session s vlastníkem. Loop ani agent fronty v něm nepracují.
- Nic se neslučuje bez schválení vlastníka. `.github/protected-files.json` má pod `approval` vzory `**` a `**/*`, takže Guard (`honzapav/ci-recipe`) vyžaduje štítek `human-approved` u každého PR.
- Spuštění loopu a agenta fronty v tomto repu blokuje runner svým manifestem (`github.jenInteraktivne`, ADR-0015 runneru).
- `templates/`, `prompt/` a dokumentace loopu zůstávají: slouží ostatním repům.

## Důsledky

- Každý PR včetně Dependabotu a vydání čeká na vlastníka; `Guard / Protected files` je do schválení červený a push schválení ruší.
- Issue v tomto repu se neoznačují `ready-for-agent`.
- Blokace spuštění je v runneru a platí až po sloučení a nasazení PR #304. Harness sám spuštění `sandcastle-loop start` v tomto repu nebrání; `.sandcastle/` zůstává pro ruční ověření (`check`, sestavení image).
- Guard ve verzi 1.2.0 nezachytí vzorem `**` cestu se zalomením řádku. `**/*` pokrývá zalomení v názvu souboru; zalomení v názvu složky zůstává nepokryté, dokud to neopraví recept.

## Co rozhodnutí znovu otevře

- Recept nebo runner umí oddělit pojistky harnessu od pomocného kódu jinak než výčtem cest.
