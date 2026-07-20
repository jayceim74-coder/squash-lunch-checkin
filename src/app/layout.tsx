import type { Metadata } from "next";
import { Black_Han_Sans, Noto_Sans_KR } from "next/font/google";
import "./globals.css";

// Black Han Sans / Noto Sans KR은 next/font/google 메타데이터상 "korean" 서브셋이
// 별도로 노출되어 있지 않다(latin/latin-ext/cyrillic/vietnamese만 preload 가능 목록에 있음).
// 다만 next/font가 실제로 받아오는 Google Fonts CSS는 subset 파라미터로 글리프를
// 제한하지 않으므로 latin만 지정해도 한글 글리프는 정상적으로 포함된다.
const blackHanSans = Black_Han_Sans({
  variable: "--font-display",
  weight: "400",
  subsets: ["latin"],
  display: "swap",
});

const notoSansKR = Noto_Sans_KR({
  variable: "--font-body",
  weight: ["400", "500", "700", "900"],
  subsets: ["latin"],
  display: "swap",
});

export const metadata: Metadata = {
  title: "점심 한게임?",
  description: "스쿼시 동호회 점심 참석 체크인",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html
      lang="ko"
      className={`${blackHanSans.variable} ${notoSansKR.variable}`}
    >
      <body>{children}</body>
    </html>
  );
}
