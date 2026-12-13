# Dejaview homepage

The promotional homepage for Dejaview, served at https://dejaview.harrisondeo.com.
It is plain HTML and CSS with no build step.

This folder is not part of the app. The Dockerfiles never copy it, `.dockerignore`
leaves it out, and it is not an npm workspace, so people who self-host Dejaview
get only the app.

## Preview

Open `index.html` in a browser, or run `npx serve site` from the repository root.

## Deploy

Any static host works. Point it at this folder, with no build command:

| Setting | Value |
| --- | --- |
| Root / output directory | `site` |
| Build command | none |
| Custom domain | `dejaview.harrisondeo.com` |

The screenshots in `images/` are smaller WebP copies of `docs/images/`. After
you update those, make new copies at 1600 pixels wide.
