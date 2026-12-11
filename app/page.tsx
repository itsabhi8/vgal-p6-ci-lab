// Phase 6 preview verification page. Synthetic content only.
const RELEASE = "v1-stable";

export default function Home() {
  return (
    <main>
      <h1>Synthetic CRM CI lab</h1>
      <p data-release={RELEASE}>Release: {RELEASE}</p>
    </main>
  );
}
