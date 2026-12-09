export default function AboutPage() {
  return (
    <div className="page">
      <h1>About</h1>
      <div className="card">
        <p>
          <strong>RAG PDF Chatbot</strong> lets you upload a PDF (for example a textbook), then ask
          questions that are answered using the content of that document.
        </p>
        <p>
          It uses Retrieval-Augmented Generation: your question is matched to the most relevant
          passages of the PDF, and those passages are given to the AI model (Gemini or Claude) to write the answer. The page
          numbers used are shown under each answer.
        </p>
        <p className="muted">
          Answers can still be incomplete or wrong. Check important facts against the original
          document. Scanned (image-only) PDFs are not supported yet.
        </p>
        <table className="kv">
          <tbody>
            <tr><td>Version</td><td>1.0.0 (MVP)</td></tr>
            <tr><td>Frontend</td><td>React + Vite</td></tr>
            <tr><td>Backend</td><td>Python + FastAPI</td></tr>
            <tr><td>Vector store</td><td>ChromaDB</td></tr>
            <tr><td>Answer model</td><td>Google Gemini or Anthropic Claude</td></tr>
          </tbody>
        </table>
      </div>
    </div>
  );
}
