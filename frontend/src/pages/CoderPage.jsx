import { useEffect, useRef, useState } from "react";
import * as api from "../api.js";
import CodePreview, { canPreviewCode } from "../components/CodePreview.jsx";
import {
  copyCodeToClipboard,
  normalizeCodeLanguage,
} from "../coderHelpers.js";
import {
  createProjectRecord,
  createProjectVersion,
  deleteCodeProject,
  loadActiveCodeProjectId,
  loadCodeProjects,
  MAX_CODE_PROJECTS,
  MAX_PROJECT_NAME_LENGTH,
  MAX_PROJECT_SOURCE_LENGTH,
  MAX_PROJECT_VERSIONS,
  saveActiveCodeProjectId,
  saveCodeProject,
} from "../services/codeProjectStorage.js";

const LANGUAGES = [
  "HTML",
  "CSS",
  "JavaScript",
  "TypeScript",
  "Python",
  "Java",
  "C++",
  "C",
  "C#",
  "Go",
  "Rust",
  "SQL",
  "PHP",
  "Ruby",
  "Swift",
  "Kotlin",
  "Bash",
  "JSON",
  "Other",
];

function projectNameFromPrompt(instructions, language) {
  const prompt = instructions.trim().replace(/\s+/g, " ");
  const prefix = `${language} - `;
  return `${prefix}${prompt.slice(0, MAX_PROJECT_NAME_LENGTH - prefix.length)}`;
}

function projectVersionsWith(project, code, language, label) {
  const versions = [...project.versions];
  if (!versions.some((version) => version.code === project.code && version.language === project.language)) {
    versions.push(createProjectVersion(project.code, project.language, "Before change"));
  }
  versions.push(createProjectVersion(code, language, label));
  return versions.slice(-MAX_PROJECT_VERSIONS);
}

function validCodeResponse(result, expectedLanguage) {
  return (
    result &&
    typeof result.code === "string" &&
    result.code.trim().length > 0 &&
    result.code.length <= MAX_PROJECT_SOURCE_LENGTH &&
    typeof result.language === "string" &&
    normalizeCodeLanguage(result.language).toLowerCase() ===
      normalizeCodeLanguage(expectedLanguage).toLowerCase()
  );
}

export default function CoderPage({ activeDocument = null, accountId = null }) {
  const [projects, setProjects] = useState([]);
  const [activeProjectId, setActiveProjectId] = useState(null);
  const [loadingProjects, setLoadingProjects] = useState(true);
  const [projectLoadError, setProjectLoadError] = useState("");
  const [saveStatuses, setSaveStatuses] = useState({});
  const [storageMessage, setStorageMessage] = useState("");
  const [generatePanelExpanded, setGeneratePanelExpanded] = useState(true);
  const [projectsPanelExpanded, setProjectsPanelExpanded] = useState(true);
  const [instructions, setInstructions] = useState("");
  const [language, setLanguage] = useState("HTML");
  const [otherLanguage, setOtherLanguage] = useState("");
  const [generationLoading, setGenerationLoading] = useState(false);
  const [generationError, setGenerationError] = useState("");
  const [copyStatus, setCopyStatus] = useState("");
  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewDraft, setPreviewDraft] = useState(null);
  const [improvementInstructions, setImprovementInstructions] = useState("");
  const [improvingProjects, setImprovingProjects] = useState(() => new Set());
  const [improvementErrors, setImprovementErrors] = useState({});
  const [proposals, setProposals] = useState({});
  const [useSelectedPdf, setUseSelectedPdf] = useState(false);
  const [renamingProjectId, setRenamingProjectId] = useState(null);
  const [renameDraft, setRenameDraft] = useState("");
  const projectsRef = useRef([]);
  const persistedRevisionsRef = useRef(new Map());
  const saveQueueRef = useRef(Promise.resolve());
  const autosaveTimersRef = useRef(new Map());
  const projectSelectionRequestRef = useRef(0);
  const hasGeneratedProjectRef = useRef(false);
  const projectStorage = {
    loadProjects: () => loadCodeProjects(accountId),
    saveProject: (project) => saveCodeProject(project, accountId),
    deleteProject: (id) => deleteCodeProject(id, accountId),
    loadActiveProjectId: () => loadActiveCodeProjectId(accountId),
    saveActiveProjectId: (id) => saveActiveCodeProjectId(id, accountId),
  };

  const activeProject = projects.find((project) => project.id === activeProjectId) || null;
  const selectedLanguage = language === "Other" ? otherLanguage.trim() : language;
  const selectedProposal = activeProject ? proposals[activeProject.id] : null;
  const activePreviewDraft =
    activeProject && previewDraft?.projectId === activeProject.id
      ? previewDraft
      : activeProject;
  const canUseSelectedPdf =
    typeof activeDocument?.id === "string" && activeDocument.status === "ready";

  const replaceProjects = (nextProjects) => {
    projectsRef.current = nextProjects;
    setProjects(nextProjects);
  };

  const setActiveProject = async (id) => {
    projectSelectionRequestRef.current += 1;
    setActiveProjectId(id);
    setPreviewOpen(false);
    setCopyStatus("");
    try {
      await projectStorage.saveActiveProjectId(id);
      setStorageMessage("");
    } catch (error) {
      setStorageMessage(error.message || "The selected project could not be saved.");
    }
  };

  const persistProject = async (project) => {
    const timer = autosaveTimersRef.current.get(project.id);
    if (timer) {
      clearTimeout(timer);
      autosaveTimersRef.current.delete(project.id);
    }
    const snapshot = { ...project, versions: [...project.versions] };
    const saveTask = saveQueueRef.current
      .catch(() => {})
      .then(() => projectStorage.saveProject(snapshot));
    saveQueueRef.current = saveTask;
    setSaveStatuses((previous) => ({ ...previous, [project.id]: "Saving…" }));

    try {
      await saveTask;
      persistedRevisionsRef.current.set(project.id, snapshot.revision || 0);
      const current = projectsRef.current.find((item) => item.id === project.id);
      const status = current?.revision === snapshot.revision ? "Saved" : "Unsaved changes";
      setSaveStatuses((previous) => ({ ...previous, [project.id]: status }));
      setStorageMessage("");
      return true;
    } catch (error) {
      const message = error.message || "The project could not be saved.";
      setSaveStatuses((previous) => ({
        ...previous,
        [project.id]: `Save failed: ${message}`,
      }));
      setStorageMessage(message);
      return false;
    }
  };

  const updateProject = (id, changes) => {
    const updatedAt = new Date().toISOString();
    const nextProjects = projectsRef.current.map((project) =>
      project.id === id
        ? {
            ...project,
            ...changes,
            updatedAt,
            revision: (project.revision || 0) + 1,
          }
        : project,
    );
    replaceProjects(nextProjects);
    return nextProjects.find((project) => project.id === id) || null;
  };

  useEffect(() => {
    let cancelled = false;
    Promise.all([
      projectStorage.loadProjects(),
      projectStorage.loadActiveProjectId(),
    ])
      .then(([storedProjects, storedActiveId]) => {
        if (cancelled) return;
        const restoredProjects = storedProjects.map((project) => ({
          ...project,
          revision: Number.isInteger(project.revision) ? project.revision : 0,
          versions: Array.isArray(project.versions) ? project.versions : [],
        }));
        projectsRef.current = restoredProjects;
        persistedRevisionsRef.current = new Map(
          restoredProjects.map((project) => [project.id, project.revision]),
        );
        setProjects(restoredProjects);
        const selectedId = restoredProjects.some((project) => project.id === storedActiveId)
          ? storedActiveId
          : restoredProjects[0]?.id || null;
        setActiveProjectId(selectedId);
        setLoadingProjects(false);
        if (selectedId !== storedActiveId) {
          projectStorage.saveActiveProjectId(selectedId).catch((error) => {
            if (!cancelled) {
              setStorageMessage(error.message || "The selected project could not be saved.");
            }
          });
        }
      })
      .catch((error) => {
        if (cancelled) return;
        setProjectLoadError(error.message || "Saved projects could not be loaded.");
        setLoadingProjects(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!activeProject || loadingProjects) return undefined;
    if (persistedRevisionsRef.current.get(activeProject.id) === activeProject.revision) {
      return undefined;
    }
    setSaveStatuses((previous) => ({
      ...previous,
      [activeProject.id]: "Unsaved changes",
    }));
    const snapshot = activeProject;
    const timer = setTimeout(() => {
      autosaveTimersRef.current.delete(activeProject.id);
      persistProject(snapshot);
    }, 500);
    autosaveTimersRef.current.set(activeProject.id, timer);
    return () => {
      clearTimeout(timer);
      if (autosaveTimersRef.current.get(activeProject.id) === timer) {
        autosaveTimersRef.current.delete(activeProject.id);
      }
    };
  }, [activeProject, loadingProjects]);

  useEffect(() => () => {
    const project = projectsRef.current.find((item) => item.id === activeProjectId);
    if (
      !project ||
      persistedRevisionsRef.current.get(project.id) === project.revision
    ) {
      return;
    }
    const snapshot = { ...project, versions: [...project.versions] };
    const saveTask = saveQueueRef.current
      .catch(() => {})
      .then(() => projectStorage.saveProject(snapshot));
    saveQueueRef.current = saveTask;
    saveTask.catch((error) => {
      setStorageMessage(error.message || "The latest project edits could not be saved.");
    });
  }, [activeProjectId]);

  useEffect(() => {
    if (!activeProject) return undefined;
    const snapshot = {
      projectId: activeProject.id,
      code: activeProject.code,
      language: activeProject.language,
    };
    const timer = setTimeout(() => setPreviewDraft(snapshot), 180);
    return () => clearTimeout(timer);
  }, [activeProject?.id, activeProject?.code, activeProject?.language]);

  const selectProject = async (id) => {
    if (id === activeProjectId) return;
    const requestId = ++projectSelectionRequestRef.current;
    while (true) {
      if (requestId !== projectSelectionRequestRef.current) return;
      const currentProject = projectsRef.current.find(
        (project) => project.id === activeProjectId,
      );
      if (
        !currentProject ||
        persistedRevisionsRef.current.get(currentProject.id) ===
          currentProject.revision
      ) {
        break;
      }
      if (!(await persistProject(currentProject))) return;
    }
    if (requestId === projectSelectionRequestRef.current) {
      await setActiveProject(id);
    }
  };

  const createBlankProject = () => {
    if (loadingProjects) return;
    if (projectsRef.current.length >= MAX_CODE_PROJECTS) {
      setStorageMessage("The project limit was reached. Delete a project before adding another.");
      return;
    }
    const project = createProjectRecord({
      name: "Untitled project",
      language: "HTML",
    });
    replaceProjects([project, ...projectsRef.current]);
    setProposals((previous) => ({ ...previous, [project.id]: undefined }));
    persistProject(project);
    setActiveProject(project.id);
  };

  const generateProject = async (event) => {
    event.preventDefault();
    if (
      loadingProjects ||
      !instructions.trim() ||
      !selectedLanguage ||
      generationLoading
    ) {
      return;
    }
    if (projectsRef.current.length >= MAX_CODE_PROJECTS) {
      setGenerationError("The project limit was reached. Delete a project before adding another.");
      return;
    }
    setGenerationLoading(true);
    setGenerationError("");
    try {
      const result = await api.generateCode({
        instructions: instructions.trim(),
        language: selectedLanguage,
      }, accountId);
      if (!validCodeResponse(result, selectedLanguage)) {
        throw new Error("The generator returned incomplete code. Please retry.");
      }
      const project = createProjectRecord({
        name: projectNameFromPrompt(instructions, result.language),
        language: result.language,
        code: result.code,
      });
      if (!hasGeneratedProjectRef.current) {
        hasGeneratedProjectRef.current = true;
        setGeneratePanelExpanded(false);
      }
      replaceProjects([project, ...projectsRef.current]);
      setGenerationError("");
      setPreviewOpen(false);
      setProposals((previous) => ({ ...previous, [project.id]: undefined }));
      await setActiveProject(project.id);
      await persistProject(project);
    } catch (error) {
      setGenerationError(error.message || "Code generation failed. Please retry.");
    } finally {
      setGenerationLoading(false);
    }
  };

  const saveActiveProject = () => {
    if (!activeProject) return;
    persistProject(activeProject);
  };

  const copyCode = async () => {
    if (!activeProject) return;
    try {
      await copyCodeToClipboard(activeProject.code);
      setCopyStatus("Code copied.");
    } catch (error) {
      setCopyStatus(error.message || "Code could not be copied.");
    }
  };

  const beginRename = (project) => {
    setRenamingProjectId(project.id);
    setRenameDraft(project.name);
  };

  const renameProject = (event, id) => {
    event.preventDefault();
    const name = renameDraft.trim();
    if (!name) return;
    const updated = updateProject(id, {
      name: name.slice(0, MAX_PROJECT_NAME_LENGTH),
    });
    if (updated) persistProject(updated);
    setRenamingProjectId(null);
  };

  const deleteProject = async (project) => {
    if (
      typeof globalThis.confirm !== "function" ||
      !globalThis.confirm(`Delete "${project.name}"? This cannot be undone.`)
    ) {
      return;
    }
    try {
      const current = projectsRef.current.find((item) => item.id === project.id);
      if (
        current &&
        persistedRevisionsRef.current.get(current.id) !== current.revision
      ) {
        await persistProject(current);
      }
      await saveQueueRef.current.catch(() => {});
      await projectStorage.deleteProject(project.id);
      const remaining = projectsRef.current.filter((item) => item.id !== project.id);
      replaceProjects(remaining);
      persistedRevisionsRef.current.delete(project.id);
      setProposals((previous) => {
        const next = { ...previous };
        delete next[project.id];
        return next;
      });
      if (project.id === activeProjectId) {
        await setActiveProject(remaining[0]?.id || null);
      }
      setStorageMessage("");
    } catch (error) {
      setStorageMessage(error.message || "The project could not be deleted.");
    }
  };

  const requestImprovement = async (event) => {
    event.preventDefault();
    if (
      !activeProject ||
      !activeProject.code.trim() ||
      !improvementInstructions.trim() ||
      improvingProjects.has(activeProject.id)
    ) {
      return;
    }
    const project = activeProject;
    setImprovingProjects((previous) => new Set(previous).add(project.id));
    setImprovementErrors((previous) => ({ ...previous, [project.id]: "" }));
    try {
      const result = await api.improveCode({
        instructions: improvementInstructions.trim(),
        language: project.language,
        current_code: project.code,
        ...(useSelectedPdf && canUseSelectedPdf
          ? { document_id: activeDocument.id }
          : {}),
      }, accountId);
      if (!validCodeResponse(result, project.language)) {
        throw new Error("The proposed revision was incomplete. Your source was not changed.");
      }
      setProposals((previous) => ({
        ...previous,
        [project.id]: {
          code: result.code,
          language: result.language,
          baseCode: project.code,
        },
      }));
      setImprovementInstructions("");
    } catch (error) {
      setImprovementErrors((previous) => ({
        ...previous,
        [project.id]: error.message || "The code could not be improved. Your source was not changed.",
      }));
    } finally {
      setImprovingProjects((previous) => {
        const next = new Set(previous);
        next.delete(project.id);
        return next;
      });
    }
  };

  const rejectProposal = (id) => {
    setProposals((previous) => {
      const next = { ...previous };
      delete next[id];
      return next;
    });
  };

  const acceptProposal = () => {
    if (!activeProject || !selectedProposal || selectedProposal.baseCode !== activeProject.code) {
      return;
    }
    const updated = updateProject(activeProject.id, {
      code: selectedProposal.code,
      language: selectedProposal.language,
      versions: projectVersionsWith(
        activeProject,
        selectedProposal.code,
        selectedProposal.language,
        "AI improvement",
      ),
    });
    if (updated) persistProject(updated);
    rejectProposal(activeProject.id);
  };

  const restoreVersion = (version) => {
    if (!activeProject || version.code === activeProject.code) return;
    const updated = updateProject(activeProject.id, {
      code: version.code,
      language: version.language,
      versions: projectVersionsWith(
        activeProject,
        version.code,
        version.language,
        "Restored version",
      ),
    });
    if (updated) persistProject(updated);
    setPreviewOpen(false);
  };

  const supportsPreview =
    activeProject && canPreviewCode(activeProject.code, activeProject.language);
  const liveCode = activePreviewDraft?.code ?? activeProject?.code ?? "";
  const liveLanguage = activePreviewDraft?.language ?? activeProject?.language ?? "";

  return (
    <div className="coder-page">
      <header className="coder-page-header">
        <div>
          <span className="eyebrow">DocuMind</span>
          <h1>Coder</h1>
          <p className="muted small">
            Generate, edit, save, and improve code projects in one workspace.
          </p>
        </div>
      </header>

      <div className="coder-top-panels">
        <section className="coder-form-panel">
          <button
            className="coder-panel-toggle"
            type="button"
            aria-expanded={generatePanelExpanded}
            aria-controls="coder-generate-panel"
            onClick={() => setGeneratePanelExpanded((expanded) => !expanded)}
          >
            <span>Generate a new project</span>
            <span aria-hidden="true">{generatePanelExpanded ? "−" : "+"}</span>
          </button>
          {generatePanelExpanded && (
            <form
              className="coder-form"
              id="coder-generate-panel"
              onSubmit={generateProject}
            >
              <label htmlFor="coder-instructions">Describe your project</label>
              <textarea
                id="coder-instructions"
                value={instructions}
                maxLength={4000}
                rows={4}
                placeholder="Describe the program, page, or feature you need…"
                onChange={(event) => setInstructions(event.target.value)}
                disabled={generationLoading}
              />
              <div className="coder-form-controls">
                <label htmlFor="coder-language">Programming language</label>
                <select
                  id="coder-language"
                  value={language}
                  onChange={(event) => setLanguage(event.target.value)}
                  disabled={generationLoading}
                >
                  {LANGUAGES.map((item) => (
                    <option key={item} value={item}>{item}</option>
                  ))}
                </select>
                {language === "Other" && (
                  <input
                    aria-label="Other programming language"
                    maxLength={40}
                    value={otherLanguage}
                    placeholder="Enter a language"
                    onChange={(event) => setOtherLanguage(event.target.value)}
                    disabled={generationLoading}
                  />
                )}
                <button
                  className="btn primary coder-generate"
                  type="submit"
                  disabled={
                    loadingProjects ||
                    generationLoading ||
                    !instructions.trim() ||
                    !selectedLanguage
                  }
                >
                  {generationLoading
                    ? "Generating…"
                    : generationError
                      ? "Retry generation"
                      : "Generate project"}
                </button>
              </div>
              {generationError && <p className="coder-error" role="alert">{generationError}</p>}
            </form>
          )}
        </section>

        <aside className="coder-project-sidebar" aria-label="Saved code projects">
          <button
            className="coder-panel-toggle"
            type="button"
            aria-expanded={projectsPanelExpanded}
            aria-controls="coder-project-panel"
            onClick={() => setProjectsPanelExpanded((expanded) => !expanded)}
          >
            <span>Projects</span>
            <span aria-hidden="true">{projectsPanelExpanded ? "−" : "+"}</span>
          </button>
          {projectsPanelExpanded && (
            <div className="coder-project-panel-content" id="coder-project-panel">
              <button
                className="btn small-btn coder-new-project"
                type="button"
                onClick={createBlankProject}
                disabled={loadingProjects}
              >
                New project
              </button>
              {projectLoadError && <p className="coder-error" role="alert">{projectLoadError}</p>}
              {storageMessage && <p className="coder-error" role="alert">{storageMessage}</p>}
              {loadingProjects ? (
                <p className="muted small">Loading projects…</p>
              ) : projects.length ? (
                <div className="coder-project-list">
                  {projects.map((project) => (
                    <div className="coder-project-row" key={project.id}>
                      {renamingProjectId === project.id ? (
                        <form
                          className="coder-rename-form"
                          onSubmit={(event) => renameProject(event, project.id)}
                        >
                          <input
                            aria-label={`Rename ${project.name}`}
                            maxLength={MAX_PROJECT_NAME_LENGTH}
                            value={renameDraft}
                            onChange={(event) => setRenameDraft(event.target.value)}
                            autoFocus
                          />
                          <button className="btn small-btn" type="submit" disabled={!renameDraft.trim()}>
                            Save
                          </button>
                          <button
                            className="btn small-btn"
                            type="button"
                            onClick={() => setRenamingProjectId(null)}
                          >
                            Cancel
                          </button>
                        </form>
                      ) : (
                        <>
                          <button
                            className={`coder-project-select${project.id === activeProjectId ? " active" : ""}`}
                            type="button"
                            aria-current={project.id === activeProjectId ? "page" : undefined}
                            onClick={() => selectProject(project.id)}
                          >
                            <strong>{project.name}</strong>
                            <span>{project.language}</span>
                          </button>
                          <div className="coder-project-actions">
                            <button
                              className="btn small-btn"
                              type="button"
                              aria-label={`Rename ${project.name}`}
                              onClick={() => beginRename(project)}
                            >
                              Rename
                            </button>
                            <button
                              className="btn small-btn"
                              type="button"
                              aria-label={`Delete ${project.name}`}
                              onClick={() => deleteProject(project)}
                            >
                              Delete
                            </button>
                          </div>
                        </>
                      )}
                    </div>
                  ))}
                </div>
              ) : (
                <p className="muted small">No saved projects yet. Generate or create a project to get started.</p>
              )}
            </div>
          )}
        </aside>
      </div>

      <div className="coder-layout">
        <div className="coder-main">

          {activeProject ? (
            <section className="coder-output" aria-label="Code project editor">
              <div className="coder-output-header">
                <div className="coder-project-heading">
                  <label htmlFor="coder-project-name">Project name</label>
                  <input
                    id="coder-project-name"
                    maxLength={MAX_PROJECT_NAME_LENGTH}
                    value={activeProject.name}
                    onChange={(event) =>
                      updateProject(activeProject.id, { name: event.target.value })
                    }
                  />
                  <span className="coder-language">{activeProject.language}</span>
                </div>
                <div className="coder-output-actions">
                  <span className="coder-save-status" role="status">
                    {saveStatuses[activeProject.id] || "Saved"}
                  </span>
                  <button className="btn small-btn" type="button" onClick={saveActiveProject}>
                    Save
                  </button>
                  <button className="btn small-btn" type="button" onClick={copyCode}>
                    Copy code
                  </button>
                  {supportsPreview && (
                    <button
                      className="btn small-btn"
                      type="button"
                      onClick={() => {
                        if (!previewOpen) {
                          setPreviewDraft({
                            projectId: activeProject.id,
                            code: activeProject.code,
                            language: activeProject.language,
                          });
                        }
                        setPreviewOpen((open) => !open);
                      }}
                    >
                      {previewOpen ? "Close preview" : "Preview"}
                    </button>
                  )}
                </div>
              </div>
              {copyStatus && <p className="muted small" role="status">{copyStatus}</p>}
              <div className={`coder-workspace${previewOpen && supportsPreview ? " with-preview" : ""}`}>
                <div className="coder-code-panel">
                  <label className="coder-editor-label" htmlFor="coder-editor">
                    Source code
                  </label>
                  <textarea
                    id="coder-editor"
                    className="coder-editor"
                    aria-label="Editable source code"
                    value={activeProject.code}
                    maxLength={MAX_PROJECT_SOURCE_LENGTH}
                    spellCheck={false}
                    wrap="off"
                    onChange={(event) =>
                      updateProject(activeProject.id, { code: event.target.value })
                    }
                  />
                </div>
                {previewOpen && supportsPreview && (
                  <div className="coder-preview-panel">
                    <CodePreview
                      code={liveCode}
                      language={liveLanguage}
                      onClose={() => setPreviewOpen(false)}
                    />
                  </div>
                )}
              </div>
              {!supportsPreview && (
                <p className="muted small">
                  Live preview is available only for HTML and CSS projects. Other languages are shown as source and are never executed.
                </p>
              )}

              <form className="coder-improvement-form" onSubmit={requestImprovement}>
                <label htmlFor="coder-improvement">Ask AI to improve this project</label>
                <textarea
                  id="coder-improvement"
                  value={improvementInstructions}
                  maxLength={4000}
                  rows={3}
                  placeholder="Describe a change, such as improving accessibility or adding a search feature…"
                  onChange={(event) => setImprovementInstructions(event.target.value)}
                  disabled={improvingProjects.has(activeProject.id)}
                />
                {canUseSelectedPdf && (
                  <label className="coder-pdf-context">
                    <input
                      type="checkbox"
                      checked={useSelectedPdf}
                      onChange={(event) => setUseSelectedPdf(event.target.checked)}
                    />
                    Ground this change in the selected PDF: {activeDocument.name}
                  </label>
                )}
                <button
                  className="btn primary"
                  type="submit"
                  disabled={
                    improvingProjects.has(activeProject.id) ||
                    !activeProject.code.trim() ||
                    !improvementInstructions.trim()
                  }
                >
                  {improvingProjects.has(activeProject.id) ? "Preparing proposal…" : "Propose improvement"}
                </button>
                {improvementErrors[activeProject.id] && (
                  <p className="coder-error" role="alert">{improvementErrors[activeProject.id]}</p>
                )}
              </form>

              {selectedProposal && (
                <section className="coder-proposal" aria-label="Proposed code improvement">
                  <div className="coder-proposal-header">
                    <h3>Proposed revision</h3>
                    <div className="coder-output-actions">
                      <button
                        className="btn small-btn"
                        type="button"
                        onClick={() => rejectProposal(activeProject.id)}
                      >
                        Reject
                      </button>
                      <button
                        className="btn primary small-btn"
                        type="button"
                        disabled={selectedProposal.baseCode !== activeProject.code}
                        onClick={acceptProposal}
                      >
                        Accept and save version
                      </button>
                    </div>
                  </div>
                  {selectedProposal.baseCode !== activeProject.code && (
                    <p className="coder-error" role="status">
                      This proposal is based on an earlier source version. Generate a new proposal before accepting it.
                    </p>
                  )}
                  <pre className="coder-proposed-code">
                    <code>{selectedProposal.code}</code>
                  </pre>
                </section>
              )}

              <details className="coder-version-history">
                <summary>Version history ({activeProject.versions.length})</summary>
                {activeProject.versions.length ? (
                  <ul>
                    {[...activeProject.versions].reverse().map((version) => (
                      <li key={version.id}>
                        <span>
                          <strong>{version.label}</strong>
                          <small>{new Date(version.createdAt).toLocaleString()}</small>
                        </span>
                        <button
                          className="btn small-btn"
                          type="button"
                          disabled={version.code === activeProject.code}
                          onClick={() => restoreVersion(version)}
                        >
                          Restore
                        </button>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="muted small">Saved versions appear here after generation or an accepted AI change.</p>
                )}
              </details>
            </section>
          ) : (
            <section className="coder-empty-project">
              {loadingProjects
                ? "Loading saved projects…"
                : "Choose a saved project or generate a new one to start editing."}
            </section>
          )}
        </div>
      </div>
    </div>
  );
}
