"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { EntryActions, entryClass, entryListClass } from "./EntryRow";
import { Plus, ExternalLink } from "lucide-react";
import { AddAchievementModal } from "./AddAchievementModal";
import { AchievementType } from "@prisma/client";
import { ACHIEVEMENT_TYPE_LABELS } from "@/lib/labels/achievement-labels";

export interface Achievement {
  id: string;
  title: string;
  description?: string;
  url?: string;
  imageUrl?: string;
  achievementType: AchievementType;
}

interface AchievementsSectionProps {
  achievements: Achievement[];
  onUpdate: (achievements: Achievement[]) => void;
  /** Ruled rows for a panel that already draws the border. */
  rows?: boolean;
}

export default function AchievementsSection({
  achievements,
  onUpdate,
  rows = false,
}: AchievementsSectionProps) {
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [editingAchievement, setEditingAchievement] =
    useState<Achievement | null>(null);

  const handleSave = (achievement: Achievement | Omit<Achievement, "id">) => {
    if ("id" in achievement && achievement.id) {
      // Editing: narrow union after runtime "id" in check — TS can't prove this
      onUpdate(
        achievements.map((a) =>
          a.id === achievement.id ? (achievement as Achievement) : a,
        ),
      );
      setEditingAchievement(null);
    } else {
      // Adding: spread + explicit id creates a full Achievement at runtime
      onUpdate([
        ...achievements,
        {
          ...achievement,
          id: `ach_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        } as Achievement,
      ]);
    }
    setIsModalOpen(false);
  };

  const handleEdit = (achievement: Achievement) => {
    setEditingAchievement(achievement);
    setIsModalOpen(true);
  };

  const handleDelete = (id: string) => {
    onUpdate(achievements.filter((a) => a.id !== id));
  };

  return (
    <div className={rows ? undefined : "space-y-3"}>
      {achievements.length === 0 ? (
        <p className="text-sm text-muted-foreground text-center py-4">
          No achievements added yet. Showcase your key accomplishments!
        </p>
      ) : (
        <div className={entryListClass(rows)}>
          {achievements.map((achievement) => (
            <div key={achievement.id} className={entryClass(rows)}>
              <div className="flex-1 min-w-0">
                <div className="flex items-center gap-2">
                  <h3 className="min-w-0 break-words text-sm font-medium">
                    {achievement.title}
                  </h3>
                  {achievement.url && (
                    <a
                      href={achievement.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      aria-label={`Open the link for ${achievement.title}`}
                      className="text-primary hover:text-primary/80 flex-shrink-0"
                    >
                      <ExternalLink className="w-3.5 h-3.5" />
                    </a>
                  )}
                </div>
                <span className="text-xs text-muted-foreground">
                  {ACHIEVEMENT_TYPE_LABELS[achievement.achievementType] ||
                    achievement.achievementType}
                </span>
                {achievement.description && (
                  <p className="text-xs text-muted-foreground mt-1 line-clamp-2">
                    {achievement.description}
                  </p>
                )}
              </div>
              <EntryActions
                name={achievement.title}
                onEdit={() => handleEdit(achievement)}
                onDelete={() => handleDelete(achievement.id)}
              />
            </div>
          ))}
        </div>
      )}

      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={() => {
          setEditingAchievement(null);
          setIsModalOpen(true);
        }}
        className={
          rows
            ? "h-11 w-full rounded-none rounded-b-xl border-0 border-t text-sm"
            : "w-full"
        }
      >
        <Plus className="w-4 h-4 mr-2" />
        Add Achievement
      </Button>

      <AddAchievementModal
        isOpen={isModalOpen}
        onClose={() => {
          setIsModalOpen(false);
          setEditingAchievement(null);
        }}
        onSave={handleSave}
        achievement={editingAchievement}
      />
    </div>
  );
}
