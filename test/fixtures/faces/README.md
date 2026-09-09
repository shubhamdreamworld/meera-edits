# Face-detection test fixtures

## apollo11-crew.jpg

- Content: official NASA portrait of the Apollo 11 crew (Neil Armstrong, Michael Collins, Buzz Aldrin) — three clearly visible, frontal faces.
- Source: https://commons.wikimedia.org/wiki/File:Apollo_11_Crew.jpg
- Original: NASA photo S69-31739, https://spaceflight.nasa.gov/gallery/images/apollo/apollo11/html/s69-31739.html
- Author: NASA
- License: Public domain (work of the U.S. federal government, NASA). Commons license tag: `PD-USGov-NASA`.
- Modification: downscaled from 4200x3300 to 400x314 and re-encoded as JPEG (ffmpeg, `-q:v 6`) to keep the fixture small (~23 KB). No other edits.

Used by `test/unit/faces.test.js` to check that the bundled YuNet detector finds at least one face with score > 0.6. The zero-face case uses a synthetic gradient generated inside the test, so no second image is needed.
