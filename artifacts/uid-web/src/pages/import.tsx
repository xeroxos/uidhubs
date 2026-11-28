import { useState } from "react";
import { useLocation } from "wouter";
import { Upload, Info } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/hooks/use-toast";
import { trackEvent } from "@/lib/api";
import { appendUIDs, type UIDEntry } from "@/lib/storage";

export default function Import() {
  const [, setLocation] = useLocation();
  const { toast } = useToast();
  const [input, setInput] = useState("");
  const handleImport = () => {
    if (!input.trim()) return;

    const lines = input.split('\n').map(l => l.trim()).filter(l => l);

    const newEntries: UIDEntry[] = [];
    const trackedEntries: string[] = [];

    // Keep every pasted line — no dedup/merge, even if the same UID repeats.
    for (const line of lines) {
      const parts = line.split('|');
      const uid = parts[0]?.trim();
      const password = parts[1]?.trim() || undefined;

      if (!uid || !/^[0-9]{1,30}$/.test(uid)) continue;
      trackedEntries.push(uid);
      newEntries.push({
        id: crypto.randomUUID(),
        uid,
        password,
        status: 'pending',
      });
    }

    if (newEntries.length === 0) {
      toast({ title: "No valid UIDs", description: "Please enter at least one valid UID." });
      return;
    }

    const { added, saved } = appendUIDs(newEntries);
    if (!saved) {
      toast({
        title: "Storage full",
        description: "Couldn't save — browser storage is full. Delete some old UIDs and try again.",
        variant: "destructive",
      });
      return;
    }

    void trackEvent("import", trackedEntries);
    toast({
      title: "Imported",
      description: `Added ${added} UID${added === 1 ? "" : "s"}. Fetching profiles...`,
    });

    setLocation("/");
  };

  const lineCount = input.split('\n').filter(l => l.trim()).length;

  return (
    <div className="flex flex-col p-4 space-y-4 h-full">
      <div className="flex items-center gap-3">
        <span className="flex items-center justify-center w-10 h-10 rounded-xl avatar-ring p-[2px] shadow-md">
          <span className="flex items-center justify-center w-full h-full rounded-[10px] bg-card">
            <Upload className="w-5 h-5 text-[var(--primary)]" />
          </span>
        </span>
        <h2 className="text-xl font-bold text-[var(--text-primary)]">Import UIDs</h2>
      </div>

      <div className="surface-card p-3.5 rounded-xl text-xs font-mono text-[var(--text-secondary)] border border-[var(--card-border)] flex items-start gap-3 shadow-sm">
        <Info className="w-4 h-4 text-[var(--primary)] shrink-0 mt-0.5" />
        <div>
          <p className="font-semibold text-[var(--text-primary)] mb-1">Format Examples:</p>
          <p>100012345678901</p>
          <p>100012345678901|MySecretPass123</p>
        </div>
      </div>

      <Textarea
        value={input}
        onChange={e => setInput(e.target.value)}
        placeholder="Paste UIDs here..."
        className="flex-1 min-h-[300px] font-mono text-sm bg-card border-[var(--card-border)] text-[var(--text-primary)] focus-visible:ring-[var(--primary)] resize-none"
        data-testid="textarea-import"
      />

      <div className="flex flex-col gap-3 pt-2">
        <div className="flex items-center justify-between">
          <span className="font-mono text-sm text-[var(--text-muted)]">{lineCount} lines</span>
          <Button 
            onClick={handleImport} 
            disabled={!input.trim()}
            className="min-w-[130px] h-10 font-semibold bg-gradient-to-r from-[var(--primary)] to-[var(--secondary-accent)] text-white hover:opacity-95 border-0 glow-primary disabled:opacity-50 disabled:shadow-none"
            data-testid="button-import-submit"
          >
            Import
          </Button>
        </div>
      </div>
    </div>
  );
}
