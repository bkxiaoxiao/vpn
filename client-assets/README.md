# Country flag assets

Bundled 60×40 PNGs avoid external image requests and inconsistent emoji rendering. `*-gray.png` / `*_gray.png` are actual grayscale pixels, not reduced-opacity colored flags. `zz` is the unknown-country globe.

Source: `country-flag-icons` 1.6.20 (MIT; see FLAG-LICENSE). Build with `npm ci && npm run generate && npm test` in this directory. Sharp 0.35.6 generates both Apple/Windows filenames and Android resource names. Source packages are build-only and are not shipped in clients.

Country identifies the node server IP's GeoIP location, not a guaranteed exit IP or node availability. The server separately provides the provider quota status used to choose color versus gray.
