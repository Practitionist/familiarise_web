"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { EntryActions, entryClass, entryListClass } from "./EntryRow";
import { Plus, Award, Calendar, ExternalLink } from "lucide-react";
import { AddCertificationModal } from "./AddCertificationModal";
import {
  formatCalendarMonthYear,
  isPastCalendarDay,
} from "@/utils/calendar-day";
import { CertificateFileRow } from "@/components/profile/CertificateFileRow";
import type { CertificateFileView } from "@/lib/profiles/certificate-file-contract";

export interface Certification {
  id: string;
  name: string;
  issuingOrganization: string;
  issueDate: Date;
  expiryDate?: Date | null;
  credentialId?: string;
  credentialUrl?: string;
}

/** Files of saved certifications, keyed by id; an id missing here is not saved yet. */
export interface CertificateFiles {
  byId: Readonly<Record<string, CertificateFileView | null>>;
  onChange: (certificationId: string, file: CertificateFileView | null) => void;
}

interface CertificationsSectionProps {
  certifications: Certification[];
  onUpdate: (certifications: Certification[]) => void;
  /** Given where certifications are already saved; onboarding attaches no files. */
  certificateFiles?: CertificateFiles;
  /** Ruled rows for a panel that already draws the border. */
  rows?: boolean;
}

export function CertificationsSection({
  certifications,
  onUpdate,
  rows = false,
  certificateFiles,
}: CertificationsSectionProps) {
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [editingCertification, setEditingCertification] =
    useState<Certification | null>(null);

  const handleSave = (
    certification: Certification | Omit<Certification, "id">,
  ) => {
    if ("id" in certification && certification.id) {
      // Editing: narrow union after runtime "id" in check — TS can't prove this
      onUpdate(
        certifications.map((c) =>
          c.id === certification.id ? (certification as Certification) : c,
        ),
      );
      setEditingCertification(null);
    } else {
      // Adding new certification
      const newCertification: Certification = {
        ...certification,
        id: `cert_${Date.now()}`,
      };
      onUpdate([...certifications, newCertification]);
    }
    setIsModalOpen(false);
  };

  const handleDelete = (id: string) => {
    onUpdate(certifications.filter((c) => c.id !== id));
  };

  const openEditModal = (certification: Certification) => {
    setEditingCertification(certification);
    setIsModalOpen(true);
  };

  const closeModal = () => {
    setEditingCertification(null);
    setIsModalOpen(false);
  };

  const isExpired = (expiryDate?: Date | null) =>
    expiryDate ? isPastCalendarDay(expiryDate) : false;

  return (
    <div className={rows ? undefined : "space-y-4"}>
      {certifications.length === 0 ? (
        <div className="text-center py-8 text-muted-foreground">
          <Award className="w-10 h-10 mx-auto mb-3 opacity-50" />
          <p className="text-sm">No certifications added yet</p>
          <p className="text-xs mt-1">
            Add your professional certifications and licenses
          </p>
        </div>
      ) : (
        <div className={entryListClass(rows)}>
          {certifications.map((cert) => (
            <div key={cert.id} className={entryClass(rows)}>
              <div className="flex-shrink-0 w-10 h-10 rounded-lg bg-primary/10 flex items-center justify-center">
                <Award className="w-5 h-5 text-primary" />
              </div>
              <div className="flex-1 min-w-0">
                <div className="flex items-center gap-2">
                  <h3 className="font-medium text-foreground">{cert.name}</h3>
                  {isExpired(cert.expiryDate) && (
                    <span className="text-xs px-2 py-0.5 rounded-full bg-destructive/10 text-destructive">
                      Expired
                    </span>
                  )}
                </div>
                <p className="text-sm text-muted-foreground">
                  {cert.issuingOrganization}
                </p>
                <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                  <span className="flex items-center gap-1">
                    <Calendar className="w-3 h-3" />
                    Issued {formatCalendarMonthYear(cert.issueDate)}
                    {cert.expiryDate &&
                      ` · Expires ${formatCalendarMonthYear(cert.expiryDate)}`}
                  </span>
                </div>
                {cert.credentialId && (
                  <p className="mt-1 text-xs text-muted-foreground">
                    Credential ID: {cert.credentialId}
                  </p>
                )}
                {cert.credentialUrl && (
                  <a
                    href={cert.credentialUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 mt-2 text-xs text-primary hover:underline"
                  >
                    View Credential
                    <ExternalLink className="w-3 h-3" />
                  </a>
                )}
                {certificateFiles &&
                  (cert.id in certificateFiles.byId ? (
                    <CertificateFileRow
                      certificationId={cert.id}
                      certificationName={cert.name}
                      file={certificateFiles.byId[cert.id] ?? null}
                      onChange={(file) =>
                        certificateFiles.onChange(cert.id, file)
                      }
                    />
                  ) : (
                    <p className="mt-2 text-xs text-muted-foreground">
                      Save your changes to attach the certificate file.
                    </p>
                  ))}
              </div>
              <EntryActions
                name={cert.name}
                onEdit={() => openEditModal(cert)}
                onDelete={() => handleDelete(cert.id)}
              />
            </div>
          ))}
        </div>
      )}

      <Button
        type="button"
        variant="outline"
        className={
          rows
            ? "h-11 w-full rounded-none rounded-b-xl border-0 border-t"
            : "w-full"
        }
        onClick={() => setIsModalOpen(true)}
      >
        <Plus className="w-4 h-4 mr-2" />
        Add Certification
      </Button>

      <AddCertificationModal
        isOpen={isModalOpen}
        onClose={closeModal}
        onSave={handleSave}
        certification={editingCertification}
        certificateFiles={certificateFiles}
      />
    </div>
  );
}
