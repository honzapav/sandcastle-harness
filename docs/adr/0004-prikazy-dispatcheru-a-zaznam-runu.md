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
- `themes --json` jen čte GitHub (čtyři volání `gh`, páté pro stavy předchůdců mimo seznam ready issues), záznamy runů a to, jestli stojí jejich tmux session. Nevolá model, nebere zámek, nic nezapisuje. U každého Theme uvádí `activeRun` (číslo runu, který na něm pracuje, `r0`, když v klonu žije loop bez čísla runu, jinak `null`) a v odpovědi `minHarness`, první verzi harnessu s těmito příkazy. Předchůdce, jehož stav GitHub nevrátil, se nikdy nečte jako hotový: Theme není `workable`, `wait` říká `predecessor state unknown` a odpověď má `incomplete: true`.
- Flagy smí stát před příkazem (`--json status --run r27`); odpověď je i tak jeden JSON objekt.
- `bootstrap.sh` drží stejnou smlouvu: když odmítne nebo selže dřív, než launcher odpoví, vytiskne JSON chybu sám (`update-in-progress` a `launcher-crashed` s kódem 75, `update-lock-failed`, `node-missing`, `install-failed`, `harness-too-old`, `bootstrap-failed` s kódem 1). `themes`, `status`, `stop` a `cleanup` s nainstalovaným harnessem na update zámek nečekají: když ho drží jiný start, odpoví hned `update-in-progress`, jinak běží nad nainstalovaným harnessem. Launcher, který skončí bez odpovědi, dá `launcher-crashed`. `run` a příkaz, který musí harness nejdřív nainstalovat, na zámek čekají nejvýš 900 s. Příkaz Dispatcheru s `--json` nebo `--theme` nepředá harnessu, který příkazy Dispatcheru nezná.
- `themes` má `incomplete: true` i tehdy, když se důvěryhodní autoři vrátili k vlastníkovi repa. Předchůdce, o kterém GitHub řekne, že neexistuje, není závislost: Theme na něj nečeká a uvádí ho v `missingPredecessors`.
- `run` je `start` s připnutím supervisoru na větev Theme (`SANDCASTLE_BRANCH`): zpracuje jeden Theme a skončí. `--account` je účet, na kterém run začíná; při limitu přejde na další účet z `keychain.claudeTokens` jako loop.
- `run` odmítne kódem 75 Theme, na kterém pracuje jiný živý run (`theme-active`), a jakýkoli Theme, dokud v klonu žije loop bez čísla runu (`loop-active`). Kontrola běží pod update zámkem. Theme runu je zapsaný ve start markeru, který vzniká pod tímto zámkem, takže platí dřív, než existuje `launch.json`; `launch.json` dřívějšího runu téhož čísla v tu chvíli přestává platit.
- `run` nikdy nepředá volání launcheru, který příkazy Dispatcheru nezná (sonda souboru jako u `launcherAdoptsLock`): odpoví `harness-too-old`, kód 1, nic nespustí. Předaný launcher ukončený signálem dá JSON chybu `handover-failed`.
- Každý číslovaný run (`--run-id`) nespouští fázi `plan` a neposílá hlášení na webhook. Příkaz `notify` repa zůstává.
- Supervisor číslovaného runu zapisuje do `.sandcastle/logs/runs/<run>/` soubor `state.json` (fáze, větev, PR, náklad, spotřeba, účet, pid a čas startu supervisoru) a na konci `result.json` ve tvaru odpovědi `status`. `result.json` vzniká jako poslední krok, po `hostPostStop`. Run `r0` nezapisuje nic.
- `status` vrací `result.json`, když existuje, s `harnessUpdatePending` přečteným v čase volání. Jinak platí `state.json`, jen dokud žije supervisor, který ho zapsal (pid a čas startu); mrtvý supervisor bez výsledku je `failed`, i když jeho tmux session ještě stojí. Supervisor známý jen podle pid platí nejvýš 15 minut od posledního zápisu, pokud run není vidět živý. Run bez jakéhokoli záznamu je `unknown`. Když launcher startuje číslo runu znovu, záznamy předchozího runu téhož čísla se nečtou a run je `preparing`; start je smaže jako první krok přípravy.
- `status` uvádí `cause` (u `failed`: `error`, `supervisor-gone`, `pid-stale`, `launcher-gone`; u `unknown`: `no-record`, `liveness-unknown`; jinak `null`) a `machineRestarted`: u `failed` a `unknown` `true`, když poslední známka života runu (poslední `state.json` supervisoru, jinak `launchedAt`) je starší než poslední boot stroje; na Linuxu rozhodne boot id ve startu supervisoru. Čas bootu se čte z `sysctl kern.boottime` (macOS) a `/proc/stat` (Linux). V ostatních stavech, u runu s výsledkem `failed` a když nejde zjistit, je `null`.
- `changedFilesTruncated` je `true`, když seznam změněných souborů dosáhl 300 položek, maxima, které GitHub vrací.
- Vytížení účtu (`account`) je to, co naposledy řekl proud událostí Claude Code (`rate_limit_event`), s časem přečtení. Chybějící číslo je `null`, nic se neodhaduje.
- `stop --json` zapíše žádost (`stop-request.json`), ukončí session, počká na konec supervisoru a spustí úklid. Supervisor, který při ukončení signálem žádost najde, pushne rozdělanou práci jedním commitem do větve runu (`src/wip.mts`), bez force. Jiné ukončení (`stop` bez `--json`, Ctrl-C, pád) nepushuje nic.
- Commit rozdělané práce v režimu docker nikdy nepouští git nad git adresářem klonu, do kterého zapisoval kontejner. Supervisor nejdřív zastaví kontejnery, které klon mountují; bez potvrzení nepushuje. Commit staví v prázdném git adresáři hostitele (objekty z repa hostitele jako alternates a z originu, soubory worktree jako pracovní strom, bez systémové a uživatelské konfigurace gitu) a pushuje na URL originu repa hostitele. Rodičem je commit, na kterém byl worktree založen, přečtený z klonu jako obyčejné soubory (40místný sha, který objekty hostitele mají). Když na něj pořád ukazuje větev na originu, jde commit do větve; jinak do samostatné větve `sandcastle-wip/<run>/<slot>/<větev>` (pole `wip.ref`), takže se nic, co pushnul někdo jiný, nerevertuje. Commity agenta, které nebyly pushnuté, se nečtou a jejich obsah jde v tom jednom commitu. Git nikdy nevstoupí do git adresáře vnořeného ve worktree: worktree s `.git` souborem nebo složkou kdekoli pod kořenem se nepushuje vůbec, gitlink větve zůstává a nic pod jeho cestou se nepřidává. Každé volání gitu dostává prostředí sestavené z krátkého seznamu; token jen volání, která mluví s originem. Kontejnery se zastavují podle mountu klonu, záznamu runu i sítě runu; bez záznamu, nálezu a vlastní sítě runu to není potvrzení. Na origin se nezakládá prázdná větev. Cesta worktree musí být skutečný adresář uvnitř klonu, symlinky se commitují jako symlinky a nad limity počtu a velikosti souborů se nepushuje nic.
- Když supervisor rozdělanou práci nepushnul (spadl nebo push selhal), zkusí to `stop --json` sám, až nic z runu nežije. Když se práce na origin nedostala z jiného důvodu než „není co pushnout“, nebo z ní něco zůstalo mimo push (`wip.leftOut`), složka runu se nesmaže: je v `cleanup.left` s důvodem a `stop` končí kódem 3. Další `stop` push zkusí znovu, `cleanup --run` ji smaže vždy. V režimu host je práce ve worktree sdíleného klonu, který úklid nemaže; nepovedený push tam nic dalšího nedrží a `stop` končí kódem 0.
- Větev, kterou origin už nemá (smazaná po sloučení PR), se znovu nezakládá: práce jde do `sandcastle-wip/<run>/<slot>/<větev>`, do prvního ze slotů 1 až 10, kde origin nic nemá. Push slotu projde, jen dokud tam origin pořád nic nemá (`--force-with-lease` s prázdným očekáváním), takže se nic dřívějšího nepřepíše. Push, který prošel, je `pushed: true`, i když se pak v režimu host nepodaří posunout lokální větev; `wip.reason` to řekne.
- `stop --json` končí kódem 3, když je run zastavený, ale úklid něco nechal (`cleanup.left`, `cleanup.dockerUnavailable`); kódy úklidu (0, 3, 75, 1) tak platí i pro `stop`. Když nejde zjistit, jestli run běží, `stop` nic neukončuje ani neuklízí a vrací 75 (`liveness-unknown`); `status` v tom případě vrací `unknown`.
- Vnitřní příkaz supervisoru se jmenuje `supervise`. `run` bez jakéhokoli argumentu zůstává supervisorem (tak ho volá session staršího launcheru); `run` s argumenty je příkaz Dispatcheru.
- Launcher zapisuje do `.sandcastle/logs/harness-update.json`, jestli poslední `start`, `check` nebo `run` našel novější harness čekající na konec runů. `run`, `status` a `result.json` to vrací jako `harnessUpdatePending`.

## Důsledky

- Stávající příkazy (`start`, `stop`, `status`, `watch`, `check`, `cleanup`) a run `r0` se chovají jako dosud.
- Runner drží kopii `fixtures/contract/` a testem hlídá shodu. Změna tvaru odpovědi je změna `schema` a obou rep.
- Harness starší než tato změna bere `run --theme …` jako svůj vnitřní `run` a spustil by supervisor v popředí. Runner proto před `run` ověřuje, že `themes --json` odpoví se `schema: 1` a `harness` není nižší než `minHarness`. Z druhé strany to tato verze kryje odmítnutím `harness-too-old`.
- Číslovaný run spuštěný ručně (`start --run-id`) také přijde o fázi `plan` a o webhook.
- Pořadí Themes u číslovaných runů určuje volající; harness u nich nevidí, co běží vedle.
- `state.json` se během volání agenta přepisuje nejvýš jednou za minutu, takže vytížení účtu ve `status` je za proudem nejvýš o minutu. Mezi voláními agenta se nemění.
- V režimu docker se historie nepushnutých commitů agenta při `stop --json` slije do jednoho commitu. Když worktree už neexistuje (volání agenta skončilo čistě) a klon má commity, které origin nemá, nic se nepushne a složka runu zůstane.
- Rozdělaná práce runu ukončeného jinak než `stop --json` zůstává ve složce runu, dokud ji úklid nesmaže; `stop --json` nad runem s mrtvým supervisorem ji pushne.
- Worktree s vnořeným git adresářem se při `stop --json` nepushne; práce zůstane ve složce runu pro člověka.
- S vypnutým egress a bez zaznamenaných id kontejnerů nejde zastavení agenta potvrdit, takže se rozdělaná práce nepushne nikdy a složku runu smaže jen `cleanup --run` operátora.
- Práce pushnutá do `sandcastle-wip/<run>/<slot>/<větev>` se do větve Theme nedostane sama; sloučí ji člověk nebo další run.
- `stop --json` čeká na konec supervisoru nejdéle po dobu rozpočtu `hostPostStop` a pěti minut navíc; pak vrací kód 75 a nic neuklízí.
- Opakované použití čísla runu přepíše záznam předchozího runu téhož čísla. Dispatcher čísla neopakuje.
- Kopie `bootstrap.sh` starší než tato změna tiskne při instalaci harnessu výstup npm na stdout; repo si šablonu zkopíruje znovu.

## Co rozhodnutí znovu otevře

- Druhý konzument příkazů s jinými potřebami než Dispatcher runneru.
- Potřeba průběžného stavu častěji než jednou za minutu nebo vytížení účtu mimo běh agenta.
- Zrušení webhooku loopu (krok 7 plánu): hlášení pak nemá ani run `r0`.
