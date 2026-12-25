# Local PDF OCR setup (English + Amharic)

DocuMind uses Tesseract OCR locally for PDF pages that contain too little selectable text. Text-based pages continue to use `pypdf` and do not need OCR. Mixed PDFs are handled page by page.

## 1. Install the Tesseract application

Install Tesseract OCR on the machine that runs the FastAPI backend. Install both language data files:

- English: `eng`
- Amharic: `amh`

On Windows, use a Tesseract 5 Windows installer and ensure the English and Amharic traineddata files are present in its `tessdata` directory. The usual executable path is `C:\Program Files\Tesseract-OCR\tesseract.exe`.

On Debian/Ubuntu, install the engine and language packages:

```bash
sudo apt-get update
sudo apt-get install -y tesseract-ocr tesseract-ocr-eng tesseract-ocr-amh
```

## 2. Install the Python packages

From the `backend` directory with the project virtual environment activated:

```powershell
python -m pip install -r requirements.txt
```

## 3. Configure the backend

The defaults are:

```dotenv
OCR_LANGUAGES=eng+amh
OCR_DPI=200
```

If Windows cannot find Tesseract automatically, add this to `backend/.env` (adjust the path if you installed it elsewhere):

```dotenv
TESSERACT_CMD=C:\Program Files\Tesseract-OCR\tesseract.exe
```

`OCR_DPI` is limited to 120–300. Higher values can help with small print but use more memory and processing time.

## 4. Verify the installation

Run these commands in the same terminal used to start the backend:

```powershell
tesseract --version
tesseract --list-langs
```

The language list must include `eng` and `amh`. Restart the backend after installing Tesseract or changing its environment settings.

## Notes

- OCR is attempted only for pages whose selectable text is shorter than `MIN_CHARS_PER_PAGE` (30 characters by default).
- For a mixed PDF, selectable-text pages are retained and only sparse pages are OCRed.
- OCR text replaces the extracted page text only when it is longer, avoiding replacement of useful text with a poorer OCR result.
- OCR is performed locally. No external OCR API is used.
- Recognition is not guaranteed for blurred, skewed, low-resolution, handwritten, or unusual-font scans.
