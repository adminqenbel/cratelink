import { RecentLinks } from "@/components/RecentLinks";
import { TransferWorkspace } from "@/components/TransferWorkspace";

export default function Home() {
  return (
    <main className="home-layout">
      <header className="home-intro">
        <h1>Send files<br className="hidden sm:block" /> between devices.</h1>
        <p>Share a link, scan a QR, or read a short code aloud.</p>
      </header>
      <TransferWorkspace />
      <RecentLinks />
    </main>
  );
}
