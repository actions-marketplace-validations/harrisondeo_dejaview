import { signInUrl } from '../api.ts';
import { Icon } from '../components/ui.tsx';

const DOCS_URL = 'https://github.com/harrisondeo/dejaview#readme';

/** What signed-out visitors see: what Dejaview is, how to set it up, and a sign-in button. */
export function LandingPage() {
  return (
    <div className="sw-app">
      <header className="sw-topbar">
        <span className="sw-brand"><Icon name="logo" /><span>Dejaview</span></span>
        <div className="spacer" />
        <a className="sw-button ghost" href={DOCS_URL}>Docs</a>
      </header>
      <main className="sw-page sw-landing">
        <section className="hero">
          <h1>Visual review for your Storybook</h1>
          <p className="sw-muted">
            Dejaview takes a screenshot of every story on each push, compares it with the last approved one,
            and lets your team approve or reject each change before the pull request merges.
          </p>
          <a className="sw-button primary big" href={signInUrl()}>Sign in with GitHub</a>
          <p className="sw-muted small">
            Dejaview only shows repositories that GitHub says you can read.
          </p>
        </section>

        <section>
          <h2>How to set it up</h2>
          <ol className="steps">
            <li>
              <strong>Sign in with GitHub.</strong>
              <span className="sw-muted">Use the button above. Dejaview asks GitHub who you are and which repositories you can see.</span>
            </li>
            <li>
              <strong>Install the Dejaview GitHub App.</strong>
              <span className="sw-muted">Click <em>Add a project</em>, then <em>Install or configure the app</em>, and choose the repositories with a Storybook. GitHub sends you back here.</span>
            </li>
            <li>
              <strong>Add the project.</strong>
              <span className="sw-muted">Click <em>Add</em> next to the repository. You need admin access to it.</span>
            </li>
            <li>
              <strong>Add the GitHub Action.</strong>
              <span className="sw-muted">Copy the workflow Dejaview shows into the repository. It runs after Storybook builds, and needs no secret.</span>
            </li>
            <li>
              <strong>Review changes.</strong>
              <span className="sw-muted">Each pull request gets a check and a comment with a link here. Approve once, and Dejaview remembers.</span>
            </li>
          </ol>
          <p className="sw-muted">Full guide, including self-hosting: <a href={DOCS_URL}>Dejaview on GitHub</a>.</p>
        </section>
      </main>
    </div>
  );
}
