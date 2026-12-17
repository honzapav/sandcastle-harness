# ADR-0004: Dispatcher řídí runy čtyřmi příkazy s JSON odpovědí; run o sobě vede záznam v logu

Stav: přijat
Datum: 2026-12-16

## Kontext

Dispatcher runneru (`honzapav/ai-queue-runner`, plán `docs/specs/2026-12-16-nepretrzity-loop-plan.md`, PR H4) vybírá Theme, spouští runy, sleduje je a zastavuje. Dosud měl jen `start`, `stop` a `status` pro člověka: text na stdout, pořadí Themes určoval harness (fáze `plan`), stav runu se četl z konce logu a o průběhu loopu informoval webhook. Runner potřebuje odpověď, kterou nemusí parsovat z textu, a musí poznat run, jehož supervisor spadl.

Vnitřní příkaz `run` (supervisor v tmux session) se jmenoval stejně jako příkaz, který plán předepisuje Dispatcheru. Session otevřená starším launcherem ho volá ještě po aktualizaci harnessu.

Zvažované možnosti pro stav runu:

- Číst stav z `loop.log`. Formát řádků je pro člověka a mění se.
- Zapisovat výsledek do složky runu (`.sandcastle/runs/<run>/result.json`, jak uvádí plán). Úklid složku runu maže, takže by `status` po `stop` neměl co vrátit.
- Zapisovat stav a výsledek do složky logů runu, kterou úklid nechává.

Zvažované možnosti pro rozdělanou práci při `stop`:

- Nechat ji ve složce runu. Úklid by ji smazal, nebo by složka musela zůstat a místo na disku by se neuvolnilo.
- Commit a push z launcheru po ukončení session. Launcher nemá token GitHubu supervisoru a v režimu docker by pouštěl git nad stromem, do kterého zapisoval kontejner.
- Commit a push ze supervisoru při ukončení, na výslovnou žádost.

## Rozhodnutí

- Příkazy `themes --json`, `run --theme <větev> --run-id r<číslo> [--account <jméno>]`, `status --run <id> --json` a `stop --run <id> --json` tisknou na stdout právě jeden JSON objekt se `schema: 1`. Vše ostatní, včetně výstupu spouštěných nástrojů (npm, docker, tmux), jde na stderr. Vzory odpovědí jsou ve `fixtures/contract/`.
- Chyba je také JSON: `{ schema, error: { reason, message, retryable } }`. Kód 75 znamená „zopakuj stejné volání později“, kód 2 chybné argumenty, kód 1 jinou chybu.
- `themes --json` jen čte GitHub (čtyři volání `gh`, páté pro stavy předchůdců mimo seznam ready issues). Nevolá model, nebere zámek, nic nezapisuje.
- `run` je `start` s připnutím supervisoru na větev Theme (`SANDCASTLE_BRANCH`): zpracuje jeden Theme a skončí. S `--account` běží jen na jmenovaném účtu a na jiný nepřepíná.
- Každý číslovaný run (`--run-id`) nespouští fázi `plan` a neposílá hlášení na webhook. Příkaz `notify` repa zůstává.
- Supervisor číslovaného runu zapisuje do `.sandcastle/logs/runs/<run>/` soubor `state.json` (fáze, větev, PR, náklad, spotřeba, účet, pid a čas startu supervisoru) a na konci `result.json` ve tvaru odpovědi `status`. `result.json` vzniká jako poslední krok, po `hostPostStop`. Run `r0` nezapisuje nic.
- `status` vrací `result.json`, když existuje. Jinak platí `state.json`, jen dokud žije supervisor, který ho zapsal (pid a čas startu); mrtvý supervisor bez výsledku je `failed`, i když jeho tmux session ještě stojí. Run bez jakéhokoli záznamu je `unknown`.
- Vytížení účtu (`account`) je to, co naposledy řekl proud událostí Claude Code (`rate_limit_event`), s časem přečtení. Chybějící číslo je `null`, nic se neodhaduje.
- `stop --json` zapíše žádost (`stop-request.json`), ukončí session, počká na konec supervisoru a spustí úklid. Supervisor, který při ukončení signálem žádost najde, pushne rozdělanou práci jedním commitem do větve runu (`src/wip.mts`), bez force. Jiné ukončení (`stop` bez `--json`, Ctrl-C, pád) nepushuje nic.
- Commit rozdělané práce v režimu docker nikdy nepouští git nad git adresářem klonu, do kterého zapisoval kontejner. Supervisor nejdřív zastaví kontejnery, které klon mountují; bez potvrzení nepushuje. Commit staví v prázdném git adresáři hostitele (objekty z repa hostitele jako alternates a z originu, soubory worktree jako pracovní strom, bez systémové a uživatelské konfigurace gitu) a pushuje na URL originu repa hostitele. Rodičem je větev, jak ji má origin; commity agenta, které nebyly pushnuté, se nečtou a jejich obsah jde v tom jednom commitu. Cesta worktree musí být skutečný adresář uvnitř klonu, symlinky se commitují jako symlinky a nad limity počtu a velikosti souborů se nepushuje nic.
- `stop --json` končí kódem 3, když je run zastavený, ale úklid něco nechal (`cleanup.left`, `cleanup.dockerUnavailable`); kódy úklidu (0, 3, 75, 1) tak platí i pro `stop`. Když nejde zjistit, jestli run běží, `stop` nic neukončuje ani neuklízí a vrací 75 (`liveness-unknown`); `status` v tom případě vrací `unknown`.
- Vnitřní příkaz supervisoru se jmenuje `supervise`. `run` bez jakéhokoli argumentu zůstává supervisorem (tak ho volá session staršího launcheru); `run` s argumenty je příkaz Dispatcheru.
- Launcher zapisuje do `.sandcastle/logs/harness-update.json`, jestli poslední `start`, `check` nebo `run` našel novější harness čekající na konec runů. `run`, `status` a `result.json` to vrací jako `harnessUpdatePending`.

## Důsledky

- Stávající příkazy (`start`, `stop`, `status`, `watch`, `check`, `cleanup`) a run `r0` se chovají jako dosud.
- Runner drží kopii `fixtures/contract/` a testem hlídá shodu. Změna tvaru odpovědi je změna `schema` a obou rep.
- Harness starší než tato změna bere `run --theme …` jako svůj vnitřní `run` a spustil by supervisor v popředí. Runner proto před `run` ověřuje, že klon umí `themes --json`.
- Číslovaný run spuštěný ručně (`start --run-id`) také přijde o fázi `plan` a o webhook.
- Pořadí Themes u číslovaných runů určuje volající; harness u nich nevidí, co běží vedle.
- `state.json` se během volání agenta přepisuje nejvýš jednou za minutu, takže vytížení účtu ve `status` je za proudem nejvýš o minutu. Mezi voláními agenta se nemění.
- V režimu docker se historie nepushnutých commitů agenta při `stop --json` slije do jednoho commitu. Když worktree už neexistuje (volání agenta skončilo čistě), nepushnuté commity v klonu zůstanou a úklid je smaže.
- Rozdělaná práce runu, který spadl nebo byl ukončen jinak než `stop --json`, zůstává ve složce runu, dokud ji úklid nesmaže.
- `stop --json` čeká na konec supervisoru nejdéle po dobu rozpočtu `hostPostStop` a pěti minut navíc; pak vrací kód 75 a nic neuklízí.
- Opakované použití čísla runu přepíše záznam předchozího runu téhož čísla. Dispatcher čísla neopakuje.
- Kopie `bootstrap.sh` starší než tato změna tiskne při instalaci harnessu výstup npm na stdout; repo si šablonu zkopíruje znovu.

## Co rozhodnutí znovu otevře

- Druhý konzument příkazů s jinými potřebami než Dispatcher runneru.
- Potřeba průběžného stavu častěji než jednou za minutu nebo vytížení účtu mimo běh agenta.
- Zrušení webhooku loopu (krok 7 plánu): hlášení pak nemá ani run `r0`.
