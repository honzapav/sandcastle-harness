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

## Rozhodnutí

- Run má id `r<číslo>`, které přiděluje Dispatcher (`--run-id`). Start bez něj je run `r0` a má cesty a jména jako před zavedením čísel: `.sandcastle/agent-repo`, `.sandcastle/logs`, tmux `sandcastle-<projekt>`, síť `sandcastle-egress-<projekt>`, proxy `sandcastle-egress-proxy-<projekt>`.
- Číslovaný run má pracovní soubory pod `.sandcastle/runs/<run>/` (`agent-repo`, `prompts`, `claude-home`, značka `hostPostStop`), logy pod `.sandcastle/logs/runs/<run>/`, tmux `sandcastle-<projekt>-<run>`, síť `sandcastle-egress-<projekt>-<run>`, proxy `sandcastle-egress-proxy-<projekt>-<run>` a konfiguraci gh v `~/.cache/sandcastle/github-app/<projekt>-<run>`. Jediné místo, které cesty a jména skládá, je `runPaths` v `src/run-dir.mts`.
- Sdílený klon zůstává jeden: čte se z něj konfigurace, Dockerfile a instalace harnessu a `checkMainTree` platí jen pro něj. Fast-forward a instalace harnessu běží pod zámkem (`src/update-lock.mts`), protože je dělá každý start.
- Run dostane port databáze a blok deseti portů za ním z rozsahu `runPorts` (výchozí 55000–55999). Porty se rezervují v jednom registru na uživatele (`~/.cache/sandcastle/run-ports`) pod zámkem a navíc ověřují bindem. Rezervace platí, dokud žije launcher nebo tmux session runu.
- Hooky a sandbox dostanou `SANDCASTLE_RUN_ID`, `SANDCASTLE_DB_NAME`, `SANDCASTLE_DB_PORT` a `SANDCASTLE_PORT_BASE`. Run `r0` je dostane jen v repu s `perRunDatabase: true`; jinak start bez čísla nic nerezervuje a nic nepředává.
- Síť a proxy runu nesou štítky `sandcastle.project`, `sandcastle.run` a `sandcastle.repo` (cesta sdíleného klonu). Úklid (`src/cleanup.mts`) bere síť a proxy za věc runu jen při shodě celého jména a všech tří štítků. Kontejner agenta zakládá knihovna Sandcastle bez štítků a s náhodným jménem; runu patří, když je připojený k síti runu (podle id sítě) nebo je jeho plné id v `resources.json` ve složce runu.
- Run běží, dokud existuje jeho tmux session nebo žije supervisor zapsaný v `resources.json` (pid a čas startu procesu). Běžící run úklid odmítne. Run `r0` se uklízí jen na výslovnou žádost a jeho složka `.sandcastle` se nemaže.

## Důsledky

- Stávající loopy (`bootstrap.sh start`) běží beze změny cest, jmen a prostředí.
- Úklid (cleanup) pozná, co patří kterému runu, podle štítků, sítě a složky runu, ne podle jména samotného.
- Jména runu a projektu se skládají pomlčkou: projekt `shop` s runem `r1` a projekt `shop-r1` s runem `r0` by měly stejný tmux socket a síť. Projekt se nesmí jmenovat `<jiný projekt>-r<číslo>`; harness to nekontroluje.
- Každý číslovaný run klonuje repo znovu (`--no-local`), takže stojí čas a místo úměrné velikosti repa, dokud se složka runu neuklidí.
- Síť a proxy založené verzí harnessu bez štítků úklid nechá být a ohlásí je. Kontejner agenta mimo síť runu (`egress.enabled: false`) úklid nenajde.
- Logy runu leží mimo složku runu, takže smazání složky po runu je nechá na stroji. Úklid logů při každém startu prochází sdílenou složku logů i složky všech číslovaných runů: logy dokončených runů komprimuje a po 12 měsících maže, složku logů číslovaného runu smaže celou, když se v ní 12 měsíců nic nezměnilo. Úklid běží nejvýš jeden najednou (zámek `.sandcastle/logs/prune-lock`).
- V režimu `sandbox: host` sdílí runy `.git` sdíleného klonu (worktree na větev); vlastní kopii repa má run jen v režimu docker.
- Repo bez `perRunDatabase` má jeden stack z `hostPreStart` pro všechny runy a `hostPostStop` kteréhokoli z nich ho shodí. Že v takovém repu běží nejvýš jeden run, hlídá Dispatcher, ne harness.
- Cílová repa přidají `.sandcastle/runs/` do `.gitignore`.

## Co rozhodnutí znovu otevře

- Runy téhož repa na víc strojích nad jedním sdíleným úložištěm.
- Potřeba víc než deseti portů na run nebo portů mimo jeden rozsah.
