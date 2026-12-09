// @vercel/analytics leveres som ESM og kan ikke lastes av Jest i CRA – den trengs ikke i testene.
jest.mock("@vercel/analytics", () => ({ track: jest.fn() }));

import { beregnEnergi, beregnTiltak, karakterFor } from "./App";

// Referanseboliger. Disse testene låser dagens modell, slik at en endring i
// beregningen må gjøres bevisst (oppdater forventningen og skriv hvorfor).
function bolig(overstyr = {}) {
  return {
    areal: 150, byggeår: 1978, boligtype: "enebolig", klimasone: "3",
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
    [{ byggeår: 1940, vinduer_type: "enkelt" }, "G"],
    [{ byggeår: 1978 }, "E"],
    [{ byggeår: 1992 }, "D"],
    [{ byggeår: 2012, vinduer_type: "trippel" }, "B"],
    [{ byggeår: 2020, oppvarming: "varmepumpe_lv", vinduer_type: "trippel" }, "A"],
  ])("enebolig %o gir merke %s", (overstyr, merke) => {
    expect(analyse(bolig(overstyr)).r.merke.merke).toBe(merke);
  });

  test("klimasone påvirker kostnad, ikke karakter", () => {
    const sør = analyse(bolig({ klimasone: "1" })).r;
    const nord = analyse(bolig({ klimasone: "5" })).r;
    expect(sør.merke.merke).toBe(nord.merke.merke);
    expect(nord.strømkostnad).toBeGreaterThan(sør.strømkostnad);
  });

  test("karaktergrensene er arealavhengige", () => {
    expect(karakterFor(130, 60).merke).toBe("B");
    expect(karakterFor(130, 250).merke).toBe("C");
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

describe("brukerflyt", () => {
  const { render, screen, fireEvent, act } = require("@testing-library/react");

  test("energimerket vises før tiltakslisten etter siste spørsmål (gratismodus)", () => {
    jest.useFakeTimers();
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
    const klikk = tekst => { fireEvent.click(screen.getByText(tekst, { exact: false })); act(() => { jest.advanceTimersByTime(400); }); };
    klikk("Start gratis analyse");
    klikk("Enebolig");
    klikk("1970–1986");
    klikk("120–180 m²");
    klikk("Oslo / Innlandet");
    klikk("Panelovner");
    klikk("Bekreft valg");
    klikk("2-lags isolerglass");
    klikk("Hopp over og generer rapport");
    expect(screen.getByRole("heading", { name: /Merke [A-G]/ })).toBeInTheDocument();
    expect(screen.getByText(/Se tiltakene som lønner seg/)).toBeInTheDocument();
    expect(screen.queryByText("Velg dine tiltak")).toBeNull();
    klikk("Se tiltakene som lønner seg");
    expect(screen.getByText("Velg dine tiltak")).toBeInTheDocument();
    jest.useRealTimers();
  });
});
