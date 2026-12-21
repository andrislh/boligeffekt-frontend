// @vercel/analytics leveres som ESM og kan ikke lastes av Jest i CRA – den trengs ikke i testene.
jest.mock("@vercel/analytics", () => ({ track: jest.fn() }));

import { analyser, beregnEnergi, beregnTiltak, karakterFor, planSteg, planSum, strømprisFor, varmepumpeEffekt, velgAlleIder } from "./App";
import { finnSted } from "./postnummer";

// Referanseboliger. Disse testene låser dagens modell, slik at en endring i
// beregningen må gjøres bevisst (oppdater forventningen og skriv hvorfor).
function bolig(overstyr = {}) {
  return {
    areal: 150, byggeår: 1978, boligtype: "enebolig", postnummer: "0150",
    oppvarming: "direkte_el", vinduer_type: "dobbel", isolering_nivå: "normal",
    antall_etasjer: 2, ...overstyr,
  };
}
function analyse(inp) {
  const r = beregnEnergi(inp);
  return { r, tiltak: beregnTiltak(r, inp) };
}

describe("energimerke", () => {
  test.each([
    // Skalaen fra 2026 har bredere C-F-trinn og strengere A/B enn den gamle.
    [{ byggeår: 1940, vinduer_type: "enkelt" }, "F"],
    [{ byggeår: 1978 }, "D"],
    [{ byggeår: 1992 }, "D"],
    [{ byggeår: 2012, vinduer_type: "trippel" }, "C"], // B/C-grensen er TEK17 med panelovner
    [{ byggeår: 2020, oppvarming: "varmepumpe_lv", vinduer_type: "trippel" }, "A"],
  ])("enebolig %o gir merke %s", (overstyr, merke) => {
    expect(analyse(bolig(overstyr)).r.merke.merke).toBe(merke);
  });

  test("stedet påvirker forbruk, ikke karakter", () => {
    const sør = analyse(bolig({ postnummer: "4006" })).r;
    const nord = analyse(bolig({ postnummer: "9020" })).r;
    expect(sør.merke.merke).toBe(nord.merke.merke);
    expect(nord.totalKwh).toBeGreaterThan(sør.totalKwh);
    // Kostnaden følger også strømprisen i området, og den er mye lavere i nord
    expect(nord.strømpris).toBeLessThan(sør.strømpris);
  });

  test("karaktergrensene er arealavhengige (Enovas skala fra 2026)", () => {
    expect(karakterFor(110, 60).merke).toBe("B");
    expect(karakterFor(110, 250).merke).toBe("C");
    // Enova: småhus 160 m² har A/B-grense 85 + 800/160 = 90 og B/C-grense 95 + 1600/160 = 105
    expect(karakterFor(90, 160).merke).toBe("A");
    expect(karakterFor(105, 160).merke).toBe("B");
    expect(karakterFor(106, 160).merke).toBe("C");
  });

  test("leilighet bruker skalaen for boligblokk", () => {
    // Boligblokk 65 m²: B/C-grense 95 + 700/65 ≈ 105,8; småhus 65 m²: 95 + 1600/65 ≈ 119,6
    expect(karakterFor(110, 65, "boligblokk").merke).toBe("C");
    expect(karakterFor(110, 65, "småhus").merke).toBe("B");
    expect(analyse(bolig({ boligtype: "leilighet", areal: 65 })).r.kategori).toBe("boligblokk");
  });

  test("fjernvarme og ved teller 0,45 i karakteren", () => {
    const el = analyse(bolig()).r;
    const fjv = analyse(bolig({ oppvarming: "fjernvarme" })).r;
    const ved = analyse(bolig({ oppvarming: "ved_pellets" })).r;
    expect(fjv.kwhPerM2).toBeLessThan(el.kwhPerM2);
    expect(ved.kwhPerM2).toBeLessThan(el.kwhPerM2);
    // Strømregningen/forbruket påvirkes ikke av vektingen
    expect(fjv.totalKwh).toBe(el.totalKwh);
  });
});

describe("Enova-regler", () => {
  const støtte = (inp, id) => analyse(inp).tiltak.find(t => t.id === id);

  test("bolig fra før 1997 får støtte til loftsisolering", () => {
    expect(støtte(bolig({ byggeår: 1992 }), "isolering_loft").støtte_snitt).toBeGreaterThan(0);
  });

  test("bolig fra 1997–2007 får ikke støtte til isolering og vinduer", () => {
    const t = støtte(bolig({ byggeår: 2002 }), "isolering_loft");
    expect(t.støtte_snitt).toBe(0);
    expect(t.enovaMerknad).toMatch(/1997/);
  });

  test("fritidsbolig får ingen støtte", () => {
    const { tiltak } = analyse(bolig({ boligtype: "hytte" }));
    expect(tiltak.every(t => t.støtte_snitt === 0)).toBe(true);
  });

  test("estimert støtte er 25 % av kostnaden, begrenset av makssatsen", () => {
    const { tiltak } = analyse(bolig());
    for (const t of tiltak) {
      expect(t.støtte_snitt).toBeLessThanOrEqual(t.støtte_max);
      if (t.id !== "solceller") expect(t.støtte_snitt).toBeLessThanOrEqual(t.kostnad_snitt * 0.25 + 250);
    }
  });

  test("maks én varmepumpe blant de anbefalte", () => {
    const { tiltak } = analyse(bolig());
    const vp = tiltak.filter(t => t.anbefalt && ["varmepumpe_ll", "varmepumpe_lv", "bergvarme"].includes(t.id));
    expect(vp.length).toBeLessThanOrEqual(1);
    expect(tiltak.filter(t => t.anbefalt).length).toBe(3);
  });
});

describe("varmepumper", () => {
  const finn = (tiltak, id) => tiltak.find(t => t.id === id);

  test("fra panelovner gir samme effekt som de faste tallene modellen brukte før", () => {
    const { tiltak } = analyse(bolig());
    expect(finn(tiltak, "varmepumpe_ll").kWh_pct).toBeCloseTo(0.36, 2);
    expect(finn(tiltak, "varmepumpe_lv").kWh_pct).toBeCloseTo(0.45, 2);
    // Bergvarme: 95 % dekning med SPF 3,5 → 1 − (0,95/3,5 + 0,05) ≈ 0,68
    expect(finn(tiltak, "bergvarme").kWh_pct).toBeCloseTo(0.679, 2);
  });

  test("effekten avhenger av dagens oppvarming", () => {
    const panel = analyse(bolig()).tiltak;
    const fjernvarme = analyse(bolig({ oppvarming: "fjernvarme" })).tiltak;
    // Fjernvarme er billigere enn strøm, så en varmepumpe sparer færre kroner
    expect(finn(fjernvarme, "varmepumpe_ll").besparelse_kr).toBeLessThan(finn(panel, "varmepumpe_ll").besparelse_kr);
    // Vedfyring har lav virkningsgrad, så andelen spart levert energi blir større
    const ved = analyse(bolig({ oppvarming: "ved_pellets" })).tiltak;
    expect(finn(ved, "varmepumpe_ll").kWh_pct).toBeGreaterThan(finn(panel, "varmepumpe_ll").kWh_pct);
  });

  test("gamle resultater uten systemfaktor bruker de faste tallene", () => {
    expect(varmepumpeEffekt("varmepumpe_ll", { oppvarmingKwh: 10000, weightedCost: 1.4 })).toBeNull();
    expect(varmepumpeEffekt("isolering_loft", { fRom: 1, oppvarmingKwh: 10000, weightedCost: 1.4 })).toBeNull();
  });
});

describe("plan steg for steg", () => {
  test("merket blir aldri dårligere for hvert steg, og siste steg gir samme merke som totalen", () => {
    const { r, tiltak } = analyse(bolig());
    const valgte = tiltak.filter(t => t.anbefalt);
    const plan = planSteg(r, valgte);
    expect(plan).toHaveLength(valgte.length);
    for (let i = 1; i < plan.length; i++) expect(plan[i].kwhEtter).toBeLessThanOrEqual(plan[i - 1].kwhEtter);
    // Samme formel som OppgraderingsFlow bruker for totalen
    const fast = r.fastLevertPerM2 ?? 59;
    const oppv = r.oppvLevertPerM2 ?? Math.max(r.kwhPerM2 - fast, 10);
    const pct = 1 - valgte.reduce((p, t) => p * (1 - (t.kWh_pct || 0)), 1);
    const totalt = karakterFor(Math.round(fast + oppv * (1 - pct)), r.areal);
    expect(plan[plan.length - 1].merkeEtter.merke).toBe(totalt.merke);
  });

  test("ingen valgte tiltak gir tom plan", () => {
    const { r } = analyse(bolig());
    expect(planSteg(r, [])).toEqual([]);
  });
});

describe("kroner", () => {
  const sum = liste => liste.reduce((s, t) => s + t.besparelse_kr, 0);

  test("planen teller ikke samme varme to ganger", () => {
    const { r, tiltak } = analyse(bolig({ vannbåren: "ja" }));
    const valgte = tiltak.filter(t => ["bergvarme", "isolering_loft", "ventilasjon"].includes(t.id));
    const oppvarming = r.oppvarmingKwh * r.weightedCost;
    const fasit = oppvarming * (1 - valgte.reduce((p, t) => p * (1 - t.kWh_pct), 1));
    const plan = planSteg(r, valgte);
    expect(Math.abs(sum(plan) - fasit)).toBeLessThan(5);
    expect(sum(plan)).toBeLessThan(sum(valgte));
    // Summen er den samme uansett rekkefølge
    expect(Math.abs(sum(planSteg(r, [...valgte].reverse())) - sum(plan))).toBeLessThan(5);
  });

  test("alle tiltak til sammen sparer aldri mer enn oppvarmingen koster", () => {
    for (const oppvarming of ["direkte_el", "fjernvarme", "ved_pellets", "olje_gass", "biokjel"]) {
      const { r, tiltak } = analyse(bolig({ oppvarming, vannbåren: "ja" }));
      const valgte = tiltak.filter(t => velgAlleIder(tiltak).includes(t.id) && t.id !== "solceller");
      expect(sum(planSteg(r, valgte))).toBeLessThan(r.oppvarmingKwh * r.weightedCost);
    }
  });

  test("varmepumpens gevinst trekkes bare fra én gang i energikostnaden", () => {
    for (const oppvarming of ["direkte_el", "varmepumpe_ll", "varmepumpe_lv"]) {
      const r = beregnEnergi(bolig({ oppvarming }));
      expect(Math.abs(r.strømkostnad - r.totalKwh * r.strømpris)).toBeLessThan(150);
    }
  });

  test("Norgespris gir lavere besparelse i sør, og ikke i Nord-Norge", () => {
    // 45 øre + 25 % mva + 36 øre nettleie = 92 øre. Nord: 45 + 27 = 72 øre uten mva.
    const pris = (nr, ...valg) => strømprisFor(finnSted(nr), ...valg);
    expect(pris("0150", true)).toBeCloseTo(0.92, 2);
    expect(pris("9020", true)).toBeCloseTo(0.72, 2);
    expect(pris("0150")).toBeCloseTo(1.30, 2);
    expect(pris("9020")).toBeCloseTo(0.50, 2);
    // Alta er i tiltakssonen og slipper elavgift. Lierne er i NO4, men betaler mva.
    expect(pris("9510")).toBeCloseTo(0.43, 2);
    expect(pris("7882")).toBeCloseTo(0.65, 2);
    // Hytter får ikke strømstøtte
    expect(pris("0150", false, true)).toBeCloseTo(1.57, 2);
    const finn = inp => analyse(inp).tiltak.find(t => t.id === "varmepumpe_ll").besparelse_kr;
    expect(finn(bolig({ norgespris: true }))).toBeLessThan(finn(bolig()));
  });

  test("kostnaden følger størrelsen på boligen", () => {
    const pris = (areal, id) => analyse(bolig({ areal, vannbåren: "ja" })).tiltak.find(t => t.id === id).kostnad_snitt;
    for (const id of ["vinduer", "isolering_vegger", "ventilasjon", "bergvarme"]) {
      expect(pris(300, id)).toBeGreaterThan(pris(65, id));
    }
  });
});

describe("tiltak som passer boligen", () => {
  const id = inp => analyse(inp).tiltak.map(t => t.id);

  test("foreslår ikke det boligen allerede har", () => {
    expect(id(bolig({ vinduer_type: "trippel" }))).not.toContain("vinduer");
    expect(id(bolig())).toContain("vinduer");
    expect(id(bolig({ byggeår: 2012 }))).not.toContain("ventilasjon");
    expect(id(bolig())).toContain("ventilasjon");
  });

  test.each(["nei", "vet_ikke", undefined])("uten vannbåren varme (%s) anbefales aldri bergvarme eller luft/vann", vannbåren => {
    for (const areal of [65, 150, 300]) for (const byggeår of [1940, 1978, 2002, 2020]) for (const postnummer of ["4006", "0150", "9020"]) {
      const { tiltak } = analyse(bolig({ vannbåren, areal, byggeår, postnummer }));
      for (const t of tiltak.filter(t => ["bergvarme", "varmepumpe_lv"].includes(t.id))) {
        expect(t.anbefalt).toBe(false);
        expect(t.merknad).toMatch(/Krever vannbåren varme/);
      }
    }
  });

  test("med vannbåren varme er rørene ikke med i prisen, og Enova-støtten er lik", () => {
    const finn = v => analyse(bolig({ vannbåren: v })).tiltak.find(t => t.id === "bergvarme");
    expect(finn("ja").merknad).toBeNull();
    expect(finn("nei").kostnad_snitt - finn("ja").kostnad_snitt).toBe(131500);
    expect(finn("nei").støtte_snitt).toBe(finn("ja").støtte_snitt);
  });

  test("tiltak som bruker over 25 år på å betale seg anbefales ikke", () => {
    for (const byggeår of [1940, 1978, 2002, 2020]) for (const postnummer of ["4006", "4612", "0150", "7010", "9020", "2560"]) {
      expect(analyse(bolig({ byggeår, postnummer })).tiltak.every(t => !t.anbefalt || t.tilbakebetaling <= 25)).toBe(true);
    }
  });

  test("alle steg i den anbefalte planen betaler seg innen 25 år, også etter stegene før", () => {
    for (const boligtype of ["leilighet", "enebolig", "hytte"]) for (const areal of [40, 150, 300]) for (const byggeår of [1940, 1978, 2020])
      for (const postnummer of ["0150", "9510"]) for (const oppvarming of ["direkte_el", "ved_pellets", "varmepumpe_ll"]) {
        const a = analyser(bolig({ boligtype, areal, byggeår, postnummer, oppvarming }));
        expect(planSteg(a, a.tiltak.filter(t => t.anbefalt)).every(t => t.tilbakebetaling <= 25)).toBe(true);
      }
  });

  test("«Mulig med anbefalte tiltak» er samme merke som planen ender på", () => {
    for (const oppvarming of ["direkte_el", "fjernvarme", "ved_pellets", "varmepumpe_ll"]) {
      const a = analyser(bolig({ oppvarming }));
      const plan = planSteg(a, a.tiltak.filter(t => t.anbefalt));
      expect(a.merkePotensial.merke).toBe(plan[plan.length - 1].merkeEtter.merke);
    }
  });

  test("ved dekker høyst 10 % av romoppvarmingen i energimerket", () => {
    const litt = beregnEnergi(bolig({ oppvarming: [{ kilde: "direkte_el", andel: 0.9 }, { kilde: "ved_pellets", andel: 0.1 }] }));
    const mye  = beregnEnergi(bolig({ oppvarming: [{ kilde: "direkte_el", andel: 0.4 }, { kilde: "ved_pellets", andel: 0.6 }] }));
    expect(mye.kwhPerM2).toBe(litt.kwhPerM2);
  });
});

describe("postnummer", () => {
  test.each([
    ["0150", "Oslo", "NO1"], ["4006", "Stavanger", "NO2"], ["7010", "Trondheim", "NO3"],
    ["9020", "Tromsø", "NO4"], ["5003", "Bergen", "NO5"], ["9146", "Kåfjord", "NO4"], ["6270", "Haram", "NO3"],
  ])("%s er %s i %s", (nr, kommune, område) => {
    expect(finnSted(nr)).toMatchObject({ kommune, område });
  });
  test("ukjente postnummer og Svalbard gir null", () => {
    for (const nr of ["0000", "9170", "12", "", undefined]) expect(finnSted(nr)).toBeNull();
  });
  test("alle postnummer gir gyldige tall", () => {
    let antall = 0;
    for (let i = 0; i < 10000; i++) {
      const postnummer = String(i).padStart(4, "0");
      if (!finnSted(postnummer)) continue;
      antall++;
      const r = beregnEnergi(bolig({ postnummer }));
      if (!(r.strømpris > 0.4 && r.strømpris < 1.4 && r.strømkostnad > 5000 && r.strømkostnad < 60000)) throw new Error(`${postnummer}: ${r.strømpris} ${r.strømkostnad}`);
    }
    expect(antall).toBeGreaterThan(5000);
  });
  test("mva følger fylket og elavgift følger tiltakssonen", () => {
    expect(finnSted("7882")).toMatchObject({ område: "NO4", utenMva: false, utenElavgift: false }); // Lierne
    expect(finnSted("9020")).toMatchObject({ utenMva: true, utenElavgift: false });                  // Tromsø
    expect(finnSted("9510")).toMatchObject({ utenMva: true, utenElavgift: true });                   // Alta
  });
  test("klimaet stiger fra kyst til innland", () => {
    expect(finnSted("4006").HDD).toBeLessThan(finnSted("0150").HDD);
    expect(finnSted("0150").HDD).toBeLessThan(finnSted("9730").HDD); // Karasjok
  });
});

test("summen i planen er lik summen av de avrundede tallene leseren ser", () => {
  const { r, tiltak } = analyse(bolig());
  const plan = planSteg(r, tiltak.filter(t => t.anbefalt));
  const s = planSum(plan);
  expect(s.besparelse % 100).toBe(0);
  expect(s.besparelse).toBe(plan.reduce((sum, t) => sum + Math.round(t.besparelse_kr / 100) * 100, 0));
  expect(planSum([{ støtte_snitt: 80000 }, { støtte_snitt: 60000 }]).støtte).toBe(100000);
});

describe("brukerflyt", () => {
  const { render, screen, fireEvent, act, within } = require("@testing-library/react");

  test("fra første spørsmål til tilbud, uten å oppgi e-post (gratismodus)", async () => {
    jest.useFakeTimers();
    window.scrollTo = jest.fn(); // finnes ikke i jsdom
    process.env.REACT_APP_FREE_MODE = "true";
    let GratisApp;
    // Last App på nytt med FREE_MODE på, men del samme React-instans som testbiblioteket.
    const ReactOuter = require("react");
    const JsxOuter = require("react/jsx-runtime");
    jest.isolateModules(() => {
      jest.doMock("react", () => ReactOuter);
      jest.doMock("react/jsx-runtime", () => JsxOuter);
      GratisApp = require("./App").default;
    });
    delete process.env.REACT_APP_FREE_MODE;
    render(<GratisApp />);
    const vent = () => act(() => { jest.advanceTimersByTime(400); });
    const klikk = tekst => { fireEvent.click(screen.getByText(tekst, { exact: false })); vent(); };
    const knapp = name => screen.getByRole("button", { name });
    // Første spørsmål står direkte på forsiden (designretning E).
    fireEvent.click(knapp("Enebolig")); vent();
    klikk("1970–1986");
    klikk("120–180 m²");
    // Postnummer: ukjent nummer gir forklaring og stopper, gyldig nummer viser kommunen
    const felt = screen.getByLabelText("Postnummer");
    fireEvent.change(felt, { target: { value: "0000" } });
    expect(screen.getByText(/Vi finner ikke dette postnummeret/)).toBeInTheDocument();
    expect(knapp(/Neste/)).toBeDisabled();
    fireEvent.change(felt, { target: { value: "0150" } });
    expect(screen.getByText("Oslo")).toBeInTheDocument();
    fireEvent.click(knapp(/Neste/)); vent();
    klikk("Panelovner");
    expect(screen.getByText("Har du vannbåren varme?")).toBeInTheDocument();
    klikk("Vet ikke");
    klikk("Bekreft valg");
    klikk("2-lags isolerglass");

    expect(screen.getByRole("heading", { name: /Merke [A-G]/ })).toBeInTheDocument();
    expect(screen.queryByText("Endre planen")).toBeNull();
    // Norgespris regner alt på nytt uten å forlate resultatet
    expect(screen.getByText(/Vi regner med 1,30 kr per kWh/)).toBeInTheDocument();
    const norgespris = screen.getByRole("group", { name: "Har du Norgespris på strøm?" });
    fireEvent.click(within(norgespris).getByRole("button", { name: "Ja" }));
    expect(screen.getByText(/Vi regner med 0,92 kr per kWh/)).toBeInTheDocument();

    klikk("Se planen din");
    expect(screen.getByRole("heading", { name: /Din plan / })).toBeInTheDocument();
    expect(screen.getByText("Var dette nyttig for deg?")).toBeInTheDocument();
    // Alle tiltakene ligger bak «Endre planen»
    expect(screen.queryByRole("checkbox", { name: "Vindusutskifting (3-lags)" })).toBeNull();
    klikk("Endre planen");
    expect(screen.getByRole("checkbox", { name: "Vindusutskifting (3-lags)" })).not.toBeChecked();

    // Tilbud kan bestilles uten e-post, og bare med samtykke
    global.fetch = jest.fn(() => Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true }) }));
    fireEvent.click(knapp("Få tilbud"));
    fireEvent.change(screen.getByLabelText("Navn"), { target: { value: "Test" } });
    fireEvent.change(screen.getByLabelText("Telefonnummer"), { target: { value: "40000000" } });
    fireEvent.click(knapp("Be om tilbud"));
    expect(global.fetch).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("checkbox", { name: /BoligEffekt kan dele/ }));
    await act(async () => { fireEvent.click(knapp("Be om tilbud")); });
    const sendt = JSON.parse(global.fetch.mock.calls[0][1].body);
    expect(sendt).toMatchObject({ region: "0150 Oslo", samtykke: true, telefon: "40000000" });
    expect(sendt.epost).toBeUndefined();
    expect(screen.getByText(/vi har fått forespørselen/)).toBeInTheDocument();

    // Rapporten sendes til e-post, med tiltakene i planen
    fireEvent.click(knapp("Send meg rapporten"));
    fireEvent.change(screen.getByLabelText("E-postadresse"), { target: { value: "test@example.com" } });
    await act(async () => { fireEvent.click(knapp("Send rapporten")); });
    expect(global.fetch.mock.calls[1][0]).toMatch(/send-rapport/);
    expect(screen.getByText("Rapporten er sendt")).toBeInTheDocument();
    // Endres planen, kan en ny rapport sendes
    fireEvent.click(screen.getByRole("checkbox", { name: "Vindusutskifting (3-lags)" }));
    expect(knapp("Send rapporten")).toBeInTheDocument();
    delete global.fetch;
    jest.useRealTimers();
  });
});

describe("bare én varmepumpe", () => {
  test("Velg alle tar med bare varmepumpen som sparer mest", () => {
    const tiltak = [
      { id: "varmepumpe_ll", besparelse_kr: 11000 },
      { id: "bergvarme", besparelse_kr: 19000 },
      { id: "varmepumpe_lv", besparelse_kr: 15000 },
      { id: "isolering_loft", besparelse_kr: 4000 },
    ];
    expect(velgAlleIder(tiltak).sort()).toEqual(["bergvarme", "isolering_loft"]);
  });
  test("uten varmepumper velges alt", () => {
    expect(velgAlleIder([{ id: "vinduer" }, { id: "tetting" }])).toEqual(["vinduer", "tetting"]);
  });
});
