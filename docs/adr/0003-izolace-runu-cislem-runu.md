# ADR-0003: Každý run má vlastní složku, jména a porty podle čísla runu

Stav: přijat
Datum: 2026-12-16

## Kontext

Harness pouštěl jeden loop na projekt. Klon agenta, logy, vygenerované prompty, značka `hostPostStop`, tmux socket, Docker síť a proxy měly jedno pevné místo a jméno a databáze z `hostPreStart` pevný port. Dispatcher runneru (`honzapav/ai-queue-runner`, návrh `docs/specs/2026-12-16-nepretrzity-loop-design.md`) spouští víc runů najednou, i v jednom repu, a po pádu uklízí podle toho, komu co patří.

Zvažované možnosti:

- Samostatný klon repa pro každý run mimo sdílený klon (`~/Agents/sandcastle/<repo>-<run>`). Každý run by instaloval harness a stavěl image znovu a umístění by určoval runner.
- Náhodné nebo časové id runu přidělené harnessem. Dispatcher by ho znal až po startu a po pádu startu by neměl podle čeho uklízet.
- Číslo runu od Dispatcheru a vše, co run vytvoří, pod tímto číslem ve sdíleném klonu.

Porty: samotná kontrola bindem nestačí, protože databáze na přidělený port začne poslouchat až za minuty; dva starty by mezitím dostaly stejný port.

Sdílená instalace: každý start může instalaci harnessu přeinstalovat a všechny runy repa ji čtou po celou dobu běhu. Run, který startuje (stavba image, `hostPreStart`), ještě nemá tmux session, takže ho jiný start podle tmuxu nevidí. Launcher, který na zámek čekal, je po jeho získání starý kód nad novými soubory.

## Rozhodnutí

- Run má id `r<číslo>`, které přiděluje Dispatcher (`--run-id`). Start bez něj je run `r0` a má cesty a jména jako před zavedením čísel: `.sandcastle/agent-repo`, `.sandcastle/logs`, tmux `sandcastle-<projekt>`, síť `sandcastle-egress-<projekt>`, proxy `sandcastle-egress-proxy-<projekt>`.
- Číslovaný run má pracovní soubory pod `.sandcastle/runs/<run>/` (`agent-repo`, `prompts`, `claude-home`, značka `hostPostStop`, záznam portů `ports.json`), logy pod `.sandcastle/logs/runs/<run>/`, tmux `sandcastle-<projekt>-<run>`, síť `sandcastle-egress-<projekt>-<run>`, proxy `sandcastle-egress-proxy-<projekt>-<run>` a konfiguraci gh v `~/.cache/sandcastle/github-app/<projekt>-<run>`. Jediné místo, které cesty a jména skládá, je `runPaths` v `src/run-dir.mts`.
- Sdílený klon zůstává jeden: čte se z něj konfigurace, Dockerfile a instalace harnessu a `checkMainTree` platí jen pro něj. Fast-forward a instalace harnessu běží pod zámkem aktualizace (`.sandcastle/logs/update-lock`, `src/update-lock.mts`), protože je dělá každý start.
- Zámek aktualizace bere i `bootstrap.sh` (stejné soubory, zapsané z bashe) pro svou instalaci a předává ho launcheru, který spouští. Launcher ho stejně předává kopii, které předává řízení. Mezi instalací a načtením launcheru tak zámek nikdo jiný nezíská.
- Držitel zámku je pid a čas startu procesu. Zámek starší než hodinu propadá; držitel se před každým krokem, který něco mění (fetch, merge, `npm ci`, `npm install`), ptá, jestli zámek ještě drží.
- Launcher si při načtení zapamatuje vlastní `package.json`. Když se po získání zámku liší od souboru na disku, předá řízení launcheru z disku dřív, než cokoli udělá.
- Start zapíše pod zámkem značku startu `.sandcastle/logs/starts/<run>.json` (pid a čas startu launcheru) a smaže ji, až má run tmux session nebo start skončil chybou. Run je „živý“, když má tmux session nebo živou značku startu. Dokud je živý kterýkoli run repa, instalace harnessu se nemění; start vypíše řádek `Harness update pending: …`, když na konec runů čeká novější verze. Předání řízení témuž launcheru po pullu instalaci nemění a proběhne i tehdy.
- Start, který teď nemůže pokračovat a stačí ho zopakovat, končí kódem 75: zámek se neuvolnil včas, stejný run už startuje nebo ještě dobíhá, konfiguraci neumí nainstalovaný harness přečíst a běží jiný run, run by sdílel stack s jiným, nebo v rozsahu `runPorts` nezbyly porty.
- V repu, které má `hostPreStart`/`hostPostStop` a `perRunDatabase: false`, se nespustí žádný run (číslovaný ani `r0`), dokud je živý jiný run téhož repa. Číslovaný run se nespustí v projektu, jehož jméno končí na `-r<číslo>`.
- Živý je i číslovaný run, jehož supervisor podle `resources.json` ve složce runu (pid a čas startu, zapisuje úklid runů) ještě běží, i když tmux session už skončila. Takový run se znovu nespustí (kód 75) a drží instalaci.
- Když konfigurace nedá jméno projektu, hledají se živé runy bez něj: značky startu, supervisoři ze složek runů a tmux sessions `sandcastle-*`, které byly spuštěné v tomto klonu.
- Čas startu procesu je na Linuxu boot id a start v tiknutích od bootu z `/proc/<pid>/stat`, jinde výstup `ps -o lstart=`. `bootstrap.sh` a launcher zapisují stejnou hodnotu; chybějící nebo prázdná hodnota znamená, že rozhoduje jen pid.
- Runy se spouští přes `bootstrap.sh`, ne přímo launcherem: jen `bootstrap.sh` drží zámek aktualizace během načítání launcheru.
- Stavba image běží pod vlastním zámkem (`.sandcastle/logs/image-lock`).
- Run dostane port databáze a blok deseti portů za ním z rozsahu `runPorts` (výchozí 21000–21999, pod efemérními porty macOS i Linuxu). Porty se rezervují v jednom registru na uživatele (`~/.cache/sandcastle/run-ports`) pod zámkem a navíc ověřují bindem na IPv4 i IPv6. Rezervace platí, dokud má run tmux session nebo živou značku startu. Při rezervaci, před `hostPreStart`, se porty zapíšou do `ports.json` runu (`r0`: `.sandcastle/logs/run-ports.json`); `stop` a úklid je odtud čtou, když záznam v registru chybí, a restart téhož runu dostane stejné porty, pokud je mezitím nedrží jiný živý run.
- Hooky a sandbox dostanou `SANDCASTLE_RUN_ID`, `SANDCASTLE_DB_NAME`, `SANDCASTLE_DB_PORT` a `SANDCASTLE_PORT_BASE`. Run `r0` je dostane jen v repu s `perRunDatabase: true`; jinak start bez čísla nic nerezervuje a nic nepředává.
- Síť a proxy runu nesou štítky `sandcastle.project`, `sandcastle.run` a `sandcastle.repo` (cesta sdíleného klonu). Úklid (`src/cleanup.mts`) bere síť a proxy za věc runu jen při shodě celého jména a všech tří štítků. Kontejner agenta zakládá knihovna Sandcastle bez štítků a s náhodným jménem; runu patří, když je připojený k síti runu (podle id sítě) nebo je jeho plné id v `resources.json` ve složce runu.
- Pro úklid run běží, dokud ho startuje launcher (značka `<run>.pending.json`, kterou launcher zapíše před čekáním na update zámek, nebo značka startu), dokud má tmux session, nebo dokud žije supervisor zapsaný v `resources.json` (pid a čas startu procesu). Běžící run úklid odmítne. Když se tmux nedá zeptat, není stav runu známý a úklid ho odmítne stejně, včetně `r0`: neznámý stav není mrtvý run. Úklid jednoho runu běží nejvýš jeden najednou (zámek `.sandcastle/logs/cleanup-lock/<run>`). Run `r0` se uklízí jen na výslovnou žádost a jeho složka `.sandcastle` se nemaže.
- Číslovaný run se nespustí na síti svého jména, která nenese jeho tři štítky; skončí před prvním během agenta. Run `r0` používá síť projektu jako dosud, se štítky i bez nich.
- Bez vlastní sítě (`egress.enabled: false`) si run zapisuje do `resources.json` kontejnery, které mají připojený jeho klon. Úklid se řídí tímto záznamem a před smazáním složky se navíc sám zeptá dockeru, které kontejnery klon připojují.
- `hostPostStop` úklid spustí jen nad hodnotami, které odpovídají startu daného runu: jméno databáze přesně `<projekt>-<run>`, porty uvnitř `runPorts`, a žádný jiný živý run tytéž porty v registru nedrží. Jinak ho nespustí a nahlásí to v `left`.
- V repu s `perRunDatabase: false` sdílí runy jeden stack. Úklid tam `hostPostStop` spustí jen tehdy, když žádný jiný run repa (včetně `r0`) neběží, nestartuje ani nedobíhá; používá stejnou detekci jako start (`src/active-runs.mts`). Jinak krok přeskočí, nahlásí ho ve `skipped` a vlastní věci runu uklidí.
- Claim běžícího `hostPostStop` nese pid a čas startu procesu; stejný pid s jiným časem startu (po restartu stroje) claim nedrží. Claim bez času startu platí na živý pid nejvýš hodinu.
- Registr portů nepustí porty runu, jehož `hostPostStop` selhal nebo nedoběhl, jinému startu: stack na nich může běžet. Úklid při obnově složky runu zapíše porty do `ports.json` runu a `--orphans` hledá runy i podle registru. Claim, který neskončil dobře, bez záznamu portů zůstává v `left`.
- Claim `hostPostStop` rozlišuje `done` a `failed`. Neúspěšný nebo nedoběhlý `hostPostStop` (v úklidu i na konci runu) úklid při dalším volání spustí znovu; porty a složka runu zůstávají, dokud neuspěje. `stop` a supervisor téhož konce loopu ho podruhé nespouští.
- gh config číslovaného runu má stejnou cestu jako gh config runu `r0` projektu `<projekt>-r<N>`. Run do něj proto při startu zapíše soubor `sandcastle-run.json` (projekt, run, klon) a úklid maže jen složku s odpovídajícím souborem.
- Návratové kódy `cleanup`: 0 nic nezůstalo a nic nebylo odmítnuto, 3 něco zůstalo nebo docker neodpověděl, 75 odmítnuto (run běží, stav neznámý, jiný úklid), 1 chyba příkazu. S `--json` jde na stdout vždy jeden objekt; `dockerUnavailable: true` znamená, že prázdný seznam runů není čistý stav.

## Důsledky

- Stávající loopy (`bootstrap.sh start`) běží beze změny cest, jmen a prostředí.
- Úklid (cleanup) pozná, co patří kterému runu, podle štítků, sítě a složky runu, ne podle jména samotného.
- Jména runu a projektu se skládají pomlčkou: projekt `shop` s runem `r1` a projekt `shop-r1` s runem `r0` mají stejný tmux socket a síť. Harness odmítne číslovaný run v projektu `…-r<číslo>`; start bez čísla v takovém projektu odmítnout nemůže, aniž by změnil chování `r0`, takže dva takové projekty na jednom stroji nesmí být.
- Repo, které loop řídí přes `bootstrap.sh`, si musí šablonu zkopírovat znovu. Stará kopie funguje dál, ale instaluje mimo zámek.
- Novější harness se nenainstaluje, dokud v repu běží nebo startuje aspoň jeden run. Repo s nepřetržitým provozem se musí nechat doběhnout (Dispatcher čte řádek `Harness update pending:`).
- Předání zámku pozná cílový launcher podle `adoptDirLock` ve svém `src/update-lock.mts`. Starší verzi harnessu se zámek nepředává a před předáním řízení se uvolní; tam mezera mezi instalací a načtením zůstává.
- Každý číslovaný run klonuje repo znovu (`--no-local`), takže stojí čas a místo úměrné velikosti repa, dokud se složka runu neuklidí.
- Síť a proxy založené verzí harnessu bez štítků úklid nechá být a ohlásí je; číslovaný run na takové síti nenastartuje, dokud ji někdo neodstraní.
- Záznam kontejnerů se plní po třech sekundách od startu agenta a pak po deseti, bez blokování loopu a s časovým limitem na dotaz. Kontejner, který záznam nestihl, najde úklid při `egress.enabled: false` podle připojeného klonu, dokud složka runu existuje.
- Značku `pending` zapisuje i `templates/bootstrap.sh` před čekáním na update zámek, pro `start` i pro `run` Dispatcheru. Repo se starší kopií `bootstrap.sh` ji dostane až z launcheru; do té doby může úklid `--orphans` smazat složku runu, který se startuje znovu.
- Záznam portů, který neodpovídá startu runu (například po změně `runPorts`), nechá run v `left`, dokud stack někdo neshodí ručně a záznam neodstraní.
- Složky zámků úklidu se nemažou; přibývá jedna malá složka na run.
- Logy runu leží mimo složku runu, takže smazání složky po runu je nechá na stroji. Úklid logů při každém startu prochází sdílenou složku logů i složky všech číslovaných runů: logy dokončených runů komprimuje a po 12 měsících maže, složku logů číslovaného runu smaže celou, když se v ní 12 měsíců nic nezměnilo. Úklid běží nejvýš jeden najednou (zámek `.sandcastle/logs/prune-lock`).
- V režimu `sandbox: host` sdílí runy `.git` sdíleného klonu (worktree na větev); vlastní kopii repa má run jen v režimu docker.
- Repo bez `perRunDatabase` má jeden stack z `hostPreStart` pro všechny runy a `hostPostStop` kteréhokoli z nich ho shodí. Druhý run v takovém repu harness odmítne (kód 75), ať je číslovaný, nebo `r0`.
- Restart runu nekontroluje bindem porty ze svého záznamu, protože na nich může ještě poslouchat jeho vlastní stack. Když je mezitím obsadil cizí program, selže až `hostPreStart`.
- Cílová repa přidají `.sandcastle/runs/` do `.gitignore`.

## Co rozhodnutí znovu otevře

- Runy téhož repa na víc strojích nad jedním sdíleným úložištěm.
- Potřeba víc než deseti portů na run nebo portů mimo jeden rozsah.
