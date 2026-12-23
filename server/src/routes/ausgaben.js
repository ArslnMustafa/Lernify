// Ausgaben: was rausgeht, pro Benutzer. Die Seite dafür liegt auf
// mustafaarslan.com, nicht in dieser Oberfläche — sie meldet sich mit
// demselben Login an und spricht nur diese Routen.
//
// Beträge stehen als ganze Cent in der Datenbank. Mit Kommazahlen hätte eine
// Monatssumme irgendwann 919,9999999 ergeben; nach aussen geht wieder Euro.
const express = require("express");
const db = require("../db");
const { requireAuth } = require("../middleware/auth");

const router = express.Router();
router.use(requireAuth);

const MAX_CENT = 100000000; // eine Million Euro: weit über allem Echten, fängt Tippfehler ab
const MAX_NOTIZ = 120;
const MAX_KATEGORIE = 40;

function istDatum(wert) {
  if (typeof wert !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(wert)) return false;
  // Schliesst 2026-02-31 aus: der Date-Konstruktor rollt so etwas weiter.
  const d = new Date(wert + "T12:00:00Z");
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === wert;
}

// Nimmt 12.34, "12.34" und "12,34" — das Komma, weil deutsche Tastaturen es
// liefern und ein stiller Fehlschlag hier Geld verschwinden liesse.
function alsCent(wert) {
  const zahl = typeof wert === "string" ? Number(wert.replace(",", ".")) : wert;
  if (typeof zahl !== "number" || !Number.isFinite(zahl)) return null;
  const cent = Math.round(zahl * 100);
  if (cent <= 0 || cent > MAX_CENT) return null;
  return cent;
}

function text(wert, max) {
  return String(wert === undefined || wert === null ? "" : wert).trim().slice(0, max);
}

function nachAussen(zeile) {
  return {
    id: zeile.id,
    datum: zeile.datum,
    betrag: zeile.cent / 100,
    kategorie: zeile.kategorie,
    notiz: zeile.notiz,
  };
}

// Liest eine Eingabe und sagt entweder, was fehlt, oder gibt die geprüften Werte.
function pruefen(body) {
  if (!body || typeof body !== "object") return { fehler: "Es kam nichts an." };
  if (!istDatum(body.datum)) return { fehler: "Das Datum muss als JJJJ-MM-TT kommen." };
  const cent = alsCent(body.betrag);
  if (cent === null) return { fehler: "Der Betrag muss eine Zahl über null sein." };
  const kategorie = text(body.kategorie, MAX_KATEGORIE) || "Sonstiges";
  return { datum: body.datum, cent, kategorie, notiz: text(body.notiz, MAX_NOTIZ) };
}

// GET /api/ausgaben            alles
// GET /api/ausgaben?monat=2026-12   nur dieser Monat
router.get("/", (req, res) => {
  const monat = req.query.monat;
  if (monat !== undefined && !/^\d{4}-\d{2}$/.test(String(monat))) {
    return res.status(400).json({ error: "Der Monat muss als JJJJ-MM kommen." });
  }

  const zeilen = monat
    ? db
        .prepare(
          `SELECT id, datum, cent, kategorie, notiz FROM ausgaben
           WHERE user_id = ? AND datum LIKE ? ORDER BY datum DESC, id DESC`
        )
        .all(req.user.id, monat + "-%")
    : db
        .prepare(
          `SELECT id, datum, cent, kategorie, notiz FROM ausgaben
           WHERE user_id = ? ORDER BY datum DESC, id DESC`
        )
        .all(req.user.id);

  res.json({ ausgaben: zeilen.map(nachAussen) });
});

router.post("/", (req, res) => {
  const geprueft = pruefen(req.body);
  if (geprueft.fehler) return res.status(400).json({ error: geprueft.fehler });

  const { lastInsertRowid } = db
    .prepare(
      `INSERT INTO ausgaben (user_id, datum, cent, kategorie, notiz) VALUES (?, ?, ?, ?, ?)`
    )
    .run(req.user.id, geprueft.datum, geprueft.cent, geprueft.kategorie, geprueft.notiz);

  res.status(201).json({
    ausgabe: nachAussen({ id: Number(lastInsertRowid), ...geprueft }),
  });
});

router.put("/:id", (req, res) => {
  const geprueft = pruefen(req.body);
  if (geprueft.fehler) return res.status(400).json({ error: geprueft.fehler });

  // user_id steht in der Bedingung, nicht nur in einer Prüfung davor: so kann
  // eine fremde Zeile gar nicht erst getroffen werden.
  const { changes } = db
    .prepare(
      `UPDATE ausgaben SET datum = ?, cent = ?, kategorie = ?, notiz = ?
       WHERE id = ? AND user_id = ?`
    )
    .run(geprueft.datum, geprueft.cent, geprueft.kategorie, geprueft.notiz,
         Number(req.params.id), req.user.id);

  if (!changes) return res.status(404).json({ error: "Diese Ausgabe gibt es nicht." });
  res.json({ ausgabe: nachAussen({ id: Number(req.params.id), ...geprueft }) });
});

router.delete("/:id", (req, res) => {
  const { changes } = db
    .prepare(`DELETE FROM ausgaben WHERE id = ? AND user_id = ?`)
    .run(Number(req.params.id), req.user.id);

  if (!changes) return res.status(404).json({ error: "Diese Ausgabe gibt es nicht." });
  res.json({ ok: true });
});

// Übernimmt eine Sicherung oder das, was vorher nur im Browser lag. Ein
// Eintrag, der nach Datum, Betrag, Kategorie und Notiz schon dasteht, wird
// übersprungen — zweimal einlesen legt also nichts doppelt an.
router.post("/import", (req, res) => {
  const liste = req.body && req.body.ausgaben;
  if (!Array.isArray(liste)) {
    return res.status(400).json({ error: "Es wird eine Liste unter \"ausgaben\" erwartet." });
  }
  if (liste.length > 5000) {
    return res.status(413).json({ error: "Das sind zu viele Einträge auf einmal." });
  }

  const vorhanden = db
    .prepare(`SELECT datum, cent, kategorie, notiz FROM ausgaben WHERE user_id = ?`)
    .all(req.user.id);
  const gesehen = new Set(
    vorhanden.map((z) => [z.datum, z.cent, z.kategorie, z.notiz].join("\u0000"))
  );

  const einfuegen = db.prepare(
    `INSERT INTO ausgaben (user_id, datum, cent, kategorie, notiz) VALUES (?, ?, ?, ?, ?)`
  );

  let uebernommen = 0;
  let uebersprungen = 0;

  db.exec("BEGIN");
  try {
    for (const eintrag of liste) {
      const geprueft = pruefen(eintrag);
      if (geprueft.fehler) { uebersprungen++; continue; }

      const schluessel = [geprueft.datum, geprueft.cent, geprueft.kategorie, geprueft.notiz].join("\u0000");
      if (gesehen.has(schluessel)) { uebersprungen++; continue; }

      einfuegen.run(req.user.id, geprueft.datum, geprueft.cent, geprueft.kategorie, geprueft.notiz);
      gesehen.add(schluessel);
      uebernommen++;
    }
    db.exec("COMMIT");
  } catch (fehler) {
    db.exec("ROLLBACK");
    throw fehler;
  }

  res.json({ uebernommen, uebersprungen });
});

module.exports = router;
