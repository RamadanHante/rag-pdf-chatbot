export default function AboutPage() {
  return (
    <div className="page about-page">
      <header className="about-hero">
        <p className="eyebrow">About DocuMind</p>
        <h1>About DocuMind</h1>
      </header>

      <section className="card about-section" aria-labelledby="about-what">
        <h2 id="about-what">What is DocuMind?</h2>
        <p>
          <strong>DocuMind</strong> is an AI-powered PDF assistant that helps you
          understand, explore, and work with information in your documents.
        </p>
        <p>
          Upload a PDF, ask questions, summarize content, generate quizzes, or
          use AI-powered tools to make your learning and research easier.
        </p>
      </section>

      <section className="card about-section" aria-labelledby="about-how">
        <h2 id="about-how">How does it work?</h2>
        <p>
          DocuMind uses <strong>Retrieval-Augmented Generation (RAG)</strong> to
          answer questions based on your documents.
        </p>
        <ol className="about-steps">
          <li>Upload a PDF document.</li>
          <li>
            DocuMind processes the document and divides its content into smaller
            passages.
          </li>
          <li>When you ask a question, it retrieves the most relevant passages.</li>
          <li>
            The retrieved content is provided to an AI model (Google Gemini or
            Anthropic Claude) to generate an answer.
          </li>
          <li>
            Relevant document page references are displayed with answers to help
            you verify the information.
          </li>
        </ol>
      </section>

      <section className="about-section" aria-labelledby="about-features">
        <h2 id="about-features">Main Features</h2>
        <ul className="about-features">
          <li className="card">
            <strong>PDF Chat:</strong> Ask questions and get answers based on
            your uploaded documents.
          </li>
          <li className="card">
            <strong>Agent Mode:</strong> Let an AI agent use available tools to
            research and solve tasks.
          </li>
          <li className="card">
            <strong>Quiz Generator:</strong> Create interactive quizzes for
            learning and self-assessment.
          </li>
          <li className="card">
            <strong>Coder:</strong> Generate code and preview HTML/CSS output.
          </li>
          <li className="card">
            <strong>Research Tools:</strong> Access supported external
            information sources through Agent Mode.
          </li>
          <li className="card">
            <strong>Document Library:</strong> Organize and access your
            documents.
          </li>
          <li className="card">
            <strong>Guest and Account Access:</strong> Use DocuMind as a guest
            or create an account for account-based data storage and
            synchronization.
          </li>
        </ul>
      </section>

      <section className="card about-section" aria-labelledby="about-technology">
        <h2 id="about-technology">Technology Stack</h2>
        <div className="about-table-wrap">
          <table className="about-table">
            <thead>
              <tr>
                <th scope="col">Component</th>
                <th scope="col">Technology</th>
              </tr>
            </thead>
            <tbody>
              <tr><td>Frontend</td><td>React + Vite</td></tr>
              <tr><td>Backend</td><td>Python + FastAPI</td></tr>
              <tr><td>Vector Database</td><td>ChromaDB</td></tr>
              <tr><td>Answer Models</td><td>Google Gemini / Anthropic Claude</td></tr>
              <tr><td>Authentication and Cloud Data</td><td>Supabase</td></tr>
              <tr><td>Retrieval Architecture</td><td>Retrieval-Augmented Generation (RAG)</td></tr>
            </tbody>
          </table>
        </div>
      </section>

      <section className="card about-developer" aria-labelledby="about-developer">
        <h2 id="about-developer">Developer Information</h2>
        <dl className="about-contact">
          <div><dt>Name</dt><dd>Ramadan Hante</dd></div>
          <div>
            <dt>Email</dt>
            <dd><a href="mailto:ramshan12k1@gmail.com">ramshan12k1@gmail.com</a></dd>
          </div>
          <div><dt>Phone</dt><dd>+251 941653355</dd></div>
        </dl>
      </section>

      <footer className="about-tagline">
        <strong>DocuMind — Understand your documents. Learn more. Work smarter.</strong>
      </footer>
    </div>
  );
}
