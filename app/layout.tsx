import "./globals.css";

export const metadata = { title: "VGAL CI lab (synthetic)" };

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
