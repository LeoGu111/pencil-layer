# Ink Pages – iPad-Testnotiz

Kopiere diese Datei als eigene Notiz in einen Test-Vault. Der lokale Build besteht aus `main.js`, `manifest.json` und `styles.css`. Erzeuge ihn mit `npm run build` und verwende diese drei Dateien gemeinsam im Plugin-Ordner des Test-Vaults.

## Werkzeugleiste im geteilten Fenster

Tippe auf den aktiven Stift und wähle eine gestrichelte Linie. Wechsle unter **Saved pens** schnell zwischen mehreren Stiften und tippe zweimal auf denselben. Das Menü soll offen bleiben und genau einen Stift markieren. Zeichne mit dem Apple Pencil und scrolle sofort mit einem Finger. Prüfe, ob Farbe, Breite und Linientyp zum gewählten Stift passen.

Bearbeite den ausgewählten Stift über das Reglersymbol. Speichere mit **+** eine andere Strichbreite. Wenn alle vier Plätze belegt sind, wähle den zu ersetzenden Stift. Prüfe nach dem Neustart, ob alle anderen Stifte ihren Platz und ihre Einstellungen behalten haben.

Verkleinere das Fenster in Split View und drehe das iPad. Prüfe, ob die Farben entweder in der Leiste oder im Stiftmenü erreichbar sind. Verschiebe die Leiste an den linken Rand und prüfe das Menü erneut.

Öffne **⋯** und wechsle zwischen **Page**, **Tools** und **PDF**. Bei wenig Platz findest du Lineal, Formen, Formeln und gegebenenfalls Rückgängig und Wiederholen über den drei Reitern. Schalte unter **Tools** die Handschrift aus und wähle anschließend den Stift. Zeichne einen Strich und scrolle gleich danach mit einem Finger.

## Punkte und kurze Striche

Schreibe mit dem Apple Pencil „i, ü, 3.14“ und ein kurzes Minuszeichen. Probiere **Fountain**, **Pencil** und **Calligraphy** jeweils aufrecht und geneigt. Tippe auch einmal leicht in eine freie Stelle. Der Punkt soll beim Aufsetzen sichtbar sein und beim Abheben an derselben Stelle bleiben. Scrolle sofort mit einem Finger weiter und öffne die Notiz erneut. Prüfe, ob die Punkte und das Minuszeichen erhalten bleiben.

## A4-Blatt anhängen

Wähle **⋯ → Page → A4** und scrolle mit einem Finger bis zum unteren Rand des letzten Blatts. Hebe den Finger an und wische dort noch einmal nach oben. Unter dem bisherigen Blatt soll genau ein neues A4-Blatt erscheinen. Zeichne auf diesem Blatt mit dem Pencil, scrolle sofort mit einem Finger weiter und öffne die Notiz erneut. Prüfe Seitenzahl und Position der Zeichnung.

## Leere Blätter entfernen

Erstelle eine kurze Notiz mit dem Wort „Rechnung“. Hänge über **⋯ → Page → Add blank page space** zwei Blätter an. Zeichne auf Blatt zwei und scrolle direkt danach mit dem Finger zu Blatt drei. Wähle **⋯ → Page → Remove last blank page**. Nur Blatt drei soll verschwinden. Wiederhole die Aktion. Blatt zwei soll mit der Zeichnung erhalten bleiben. Öffne die Notiz erneut und vergleiche die Zeichnung in Editor, Lesemodus und PDF. Die PDF soll genau zwei Seiten haben.

## Rechnung

Schreibe mit dem Apple Pencil die Nebenrechnung unter diesen Absatz und zeichne einen Pfeil auf **Ergebnis**. Scrolle unmittelbar danach mit einem Finger und schreibe an der neuen Position weiter. Prüfe, ob der Finger scrollt, der Stift weiterzeichnet und der Textcursor an seiner Position bleibt.

Ergebnis der Rechnung: 12,5 mA.

## Zoom und Fingergesten

Setze das Wort **Ergebnis** aus der Rechnung zwischen zwei Fingerspitzen und ziehe sie zügig auseinander. Verschiebe dabei beide Finger ein Stück nach oben. Beobachte, ob das Wort zwischen den Fingern bleibt, solange noch Platz zum Scrollen ist. Zoome bis 300 % und ziehe die Finger wieder zusammen. Der Zoom sollte bei der ersten Gegenbewegung reagieren.

Scrolle mitten in die Notiz und tippe in der Zoom-Anzeige auf **100%**. Dieselbe Zeile sollte in der Fenstermitte bleiben. Prüfe bei 50 %, ob die Seite mittig sitzt. Zeichne einen kurzen Strich, scrolle sofort mit einem Finger und tippe dann kurz mit zwei Fingern für Rückgängig. Ein Drei-Finger-Tipp sollte genau diesen Strich wiederherstellen.

## Textumbruch

Markiere mit dem Textmarker im folgenden Absatz die Wörter „dieselben Wörter“. Drehe das iPad oder ändere die Fensterbreite, sodass der Absatz anders umbricht. Prüfe, ob die Markierung an denselben Wörtern bleibt und die Skizze neben der vorgesehenen Textstelle erscheint.

Dieser Absatz ist lang genug für mehrere Zeilen und hilft dabei, dieselben Wörter nach einer Änderung der Fensterbreite im Editor und im Lesemodus wiederzufinden.

## Schaltbild und Seitenumbruch

Füge unter diesem Abschnitt einen Zeichenbereich für ein einfaches Schaltbild ein. Zeichne oben eine Quelle, in der Mitte einen Widerstand und unten einen Masseanschluss. Verlängere den Zeichenbereich, bis das PDF einen Seitenwechsel enthält. Ergänze auf beiden Seiten des erwarteten Umbruchs je eine beschriftete Markierung.

Wähle unter **⋯ → PDF** den gewünschten Stil und aktiviere **Include ink**. Tippe auf **Export PDF**. Vergleiche die gleiche Notiz im Editor, im Lesemodus und in der auf dem iPad erzeugten PDF. Prüfe Reihenfolge, Zuordnung zum Text und sichtbare Teilstücke am Seitenwechsel. Öffne die Notiz anschließend erneut und kontrolliere, ob die gespeicherten Striche wieder erscheinen.

Halte beim Test Obsidian- und iPadOS-Version, Seiteneinstellungen und die betroffene PDF-Seite fest.

## A4 mit und ohne Dateinamen

Starte mit einer leeren Notiz ohne Markdown-Text und wähle A4 mit Punktraster. Hänge ein Blatt an. Zeichne einen senkrechten Strich über die Seitengrenze und einen kurzen Strich oben auf Blatt zwei. Vergleiche Editor, Lesemodus und PDF. Exportiere mit Papiermuster, Standardrändern und 100 % ohne Dateinamen. Es sollen genau zwei Seiten entstehen. Der senkrechte Strich und das Raster müssen auf beiden Seiten denselben Abstand zum linken Rand haben. Wiederhole den Export aus dem Lesemodus.

Öffne eine kurze Notiz mit dem Wort „Rechnung“ und sichtbarem Inline-Titel. Wähle A4 im Hochformat und füge ein zweites Blatt hinzu. Zeichne einen Strich über die gestrichelte Linie und einen kurzen grünen Strich knapp darunter. Setze „Seite 2“ als Textfeld daneben. Vergleiche die Positionen im Editor und im Lesemodus.

Exportiere aus dem Editor mit **Include ink**, A4, Standardrändern und 100 % Skalierung. Teste **Themed** und **Document** jeweils mit und ohne Dateinamen. In allen vier PDFs sollen genau zwei Blätter erscheinen. Der lange Strich soll sich auf dem zweiten Blatt fortsetzen. Der grüne Strich und das Textfeld sollen dort denselben Abstand zur oberen Druckkante haben wie zur gestrichelten Linie im Editor.

Hänge ein drittes Blatt an und lass es leer. Die PDF soll jetzt genau drei Seiten haben. Prüfe danach in einer neuen einseitigen Notiz, ob ein Textfeld knapp über dem unteren Rand auf Blatt eins bleibt. Wiederhole die Probe mit A4 im Querformat. Stelle dafür auch im Exportdialog Querformat ein.

Für den automatisierten Vergleich am Rechner brauchst du Chrome, Poppler (`pdfinfo` und `pdftoppm`) und `playwright-core` (`npm install --no-save playwright-core`). Starte im Projektordner `node scripts/zoom-check/check-pdf.cjs`. Der Test vergleicht Editor, Lesemodus und Druckansicht, zählt die Seiten der PDFs in `dist/pdf-check` und misst die Position des grünen Strichs. Der Test auf dem iPad bleibt erforderlich.

## Auswahl und Füllung

Wähle einen blauen Stift. Öffne **Shapes → Rectangle**, wähle **Light** und unter **Fill color** Rot. Ziehe mit dem Pencil ein Rechteck auf und scrolle sofort mit einem Finger. Der Rand soll blau und die Fläche hellrot sein. Tippe in die Fläche und ziehe die Auswahl nach links und rechts. Wiederhole das mit dem Lineal und bei 200 % Zoom. Dabei sollen die Seitenleisten geschlossen bleiben. Prüfe danach, ob der Finger wieder scrollt.

Wähle **Shapes → Freehand → Solid** und eine eigene Füllfarbe. Zeichne einen geschlossenen Umriss in einem Zug, dann einen offenen Bogen und einen Pfeil. Nur der Umriss soll gefüllt sein. Verschiebe und kopiere ihn. Tippe auf **Pen** und schreibe „100“. Die Nullen sollen innen frei bleiben. Vergleiche die Formen nach dem erneuten Öffnen im Editor, im Lesemodus und in der PDF.

## Textfelder auf Paper

Tippe neben die Rechnung. Es soll weder ein Textfeld noch eine Tastatur erscheinen. Wähle **T**. Die Leiste und die Farben sollen an ihrem Platz bleiben. Tippe neben die Rechnung und gib „12,5 mA“ ein. Tippe erneut auf **T**. Wähle mit einem Fingertipp das Feld aus und verschiebe es am Griff. Erst ein weiterer Tipp auf das Feld soll die Tastatur öffnen. Zeichne mit dem Pencil neben dem Feld und scrolle direkt danach mit einem Finger. Setze auf dem zweiten Blatt ein weiteres Feld. Öffne die Notiz erneut und vergleiche die Positionen im Editor, im Lesemodus und in der exportierten PDF.

Scrolle bis zum Ende des letzten Blatts. Tippe auf **T** und kurz über den unteren Blattrand. Schreibe mehrere Zeilen. Die aktuelle Zeile muss über der Bildschirmtastatur bleiben. Schließe die Tastatur und prüfe, ob das Feld an der ursprünglichen Stelle steht und die Seitenzahl stimmt. Verschiebe es am Griff in beide Richtungen, ohne dass sich eine Seitenleiste öffnet.

Tippe in der Kopfzeile auf den Stift. Der durchgestrichene Stift zeigt an, dass Ink Pages für diese Notiz aus ist. Bearbeite den Markdown-Text und wechsle zur zweiten Notiz. Dort soll Ink Pages weiterhin aktiv sein. Kehre zurück und tippe auf den durchgestrichenen Stift. Zeichnungen und Textfelder sollen wieder erscheinen. Prüfe auch das Häkchen neben **Ink Pages** im ⋯-Menü der Notiz.

## Notizwechsel und Rückgängig

Öffne im selben Tab erst diese Notiz und dann eine zweite. Wechsle einmal während der Formelerkennung und einmal bei sichtbarer LaTeX-Vorschau. Die zweite Notiz muss ohne Formelleiste und ohne Übernahme der vorherigen Striche starten. Kehre sofort zurück und prüfe, ob eine verspätete Antwort die Leiste erneut öffnet.

Schreibe im Markdown-Modus einen Satz. Tippe bei aktivem **Tap empty space to type** unter den Satz und zeichne dort, ohne Text einzugeben. Einmal **Cmd+Z** soll die letzte Texteingabe zurücknehmen. **Cmd+Shift+Z** soll sie ohne zusätzliche Leerzeilen wiederherstellen.
