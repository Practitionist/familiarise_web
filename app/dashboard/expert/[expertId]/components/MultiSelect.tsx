"use client";

import * as React from "react";

interface Option {
  value: string;
  label: string;
}

interface MultiSelectProps {
  options: Option[];
  selected: string[];
  onChange: (values: string[]) => void;
  placeholder?: string;
  /** The visible label above the control; names it for a screen reader. */
  label: string;
}

export function MultiSelect({
  options = [],
  selected = [],
  onChange,
  placeholder = "Select options",
  label,
}: MultiSelectProps) {
  const [isOpen, setIsOpen] = React.useState(false);
  const [searchTerm, setSearchTerm] = React.useState("");
  const containerRef = React.useRef<HTMLDivElement>(null);

  // Ensure we're working with arrays
  const safeSelected = Array.isArray(selected) ? selected : [];
  const safeOptions = Array.isArray(options) ? options : [];

  const selectedOptions = safeOptions.filter((option) =>
    safeSelected.includes(option.value),
  );

  const filteredOptions = safeOptions.filter((option) =>
    option.label.toLowerCase().includes(searchTerm.toLowerCase()),
  );

  // Handle clicking outside to close dropdown
  React.useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      if (
        containerRef.current &&
        !containerRef.current.contains(event.target as Node)
      ) {
        setIsOpen(false);
      }
    }

    document.addEventListener("mousedown", handleClickOutside);
    return () => {
      document.removeEventListener("mousedown", handleClickOutside);
    };
  }, []);

  const handleToggleOption = (value: string) => {
    const newSelected = safeSelected.includes(value)
      ? safeSelected.filter((item) => item !== value)
      : [...safeSelected, value];
    onChange(newSelected);
  };

  const handleRemoveOption = (e: React.MouseEvent, valueToRemove: string) => {
    e.stopPropagation();
    const newSelected = safeSelected.filter((value) => value !== valueToRemove);
    onChange(newSelected);
  };

  return (
    <div
      className="relative"
      ref={containerRef}
      onKeyDown={(e) => {
        if (e.key === "Escape") setIsOpen(false);
      }}
    >
      <div className="flex min-h-10 flex-wrap items-center gap-1 rounded-md border border-input bg-background px-2 py-1">
        {selectedOptions.map((option) => (
          <span
            key={option.value}
            className="flex items-center gap-1 rounded-md bg-muted pl-2 text-sm"
          >
            {option.label}
            <button
              type="button"
              onClick={(e) => handleRemoveOption(e, option.value)}
              aria-label={`Remove ${option.label}`}
              className="h-8 w-8 rounded-md text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              ×
            </button>
          </span>
        ))}
        <button
          type="button"
          onClick={() => setIsOpen(!isOpen)}
          aria-expanded={isOpen}
          aria-label={`${selectedOptions.length > 0 ? "Add more" : placeholder}: ${label}`}
          className="min-h-8 min-w-24 flex-1 rounded-md px-1 text-left text-sm text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {selectedOptions.length > 0 ? "Add more" : placeholder}
        </button>
      </div>

      {isOpen && (
        <div className="absolute z-20 mt-1 max-h-60 w-full overflow-auto rounded-md border border-border bg-card shadow-lg">
          <div className="sticky top-0 border-b border-border bg-card p-2">
            <input
              type="search"
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              // Enter must not save the form the picker sits in.
              onKeyDown={(e) => e.key === "Enter" && e.preventDefault()}
              className="h-10 w-full rounded-md border border-input px-2 text-base sm:text-sm"
              placeholder="Search..."
              aria-label={`Search ${label.toLowerCase()}`}
            />
          </div>
          {filteredOptions.map((option) => (
            <label
              key={option.value}
              className={`flex min-h-10 cursor-pointer items-center gap-2 px-3 text-sm hover:bg-muted ${
                safeSelected.includes(option.value) ? "bg-muted/50" : ""
              }`}
            >
              <input
                type="checkbox"
                checked={safeSelected.includes(option.value)}
                onChange={() => handleToggleOption(option.value)}
                className="h-4 w-4"
              />
              <span>{option.label}</span>
            </label>
          ))}
          {filteredOptions.length === 0 && (
            <div className="px-3 py-2 text-sm text-muted-foreground">
              No options available
            </div>
          )}
        </div>
      )}
    </div>
  );
}
