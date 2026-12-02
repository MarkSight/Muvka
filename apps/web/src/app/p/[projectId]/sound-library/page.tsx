"use client";

import { SoundLibraryPanel } from "@/components/sound/SoundLibraryPanel";
import { useParams } from "next/navigation";
import "./soundLibrary.css";

/** 项目内音效库；场景床、配乐的应用仍在制作页「音频」页签。 */
export default function SoundLibraryPage() {
  const { projectId } = useParams<{ projectId: string }>();
  return <SoundLibraryPanel key={projectId} projectId={projectId} />;
}
