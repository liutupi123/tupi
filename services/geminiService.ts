import { GoogleGenAI, Type } from "@google/genai";
import { PodcastContent } from "../types";
// @ts-ignore
import JSZip from "jszip";

const getClient = () => {
  const apiKey = process.env.API_KEY;
  if (!apiKey) {
    throw new Error("API Key not found in environment variables");
  }
  return new GoogleGenAI({ apiKey });
};

export const DEFAULT_SCRIPT_PROMPT = `我叫刘土皮，我正在录制一个播客，是读书情感类的播客，播客的名字叫《nothing impossible》,请通读这本书的内容，写一个播客稿给我，要求语言自然流畅，有趣味性，通俗易懂，并且富有情感，有感染力，时间1小时左右生成我需要的播客文稿跟这一期的播客简介`;

/**
 * Helper to parse XML from a zip file
 */
async function parseXml(zip: any, path: string) {
  const file = zip.file(path);
  if (!file) return null;
  const text = await file.async("text");
  return new DOMParser().parseFromString(text, "application/xml");
}

/**
 * Resolve relative paths in EPUB structure
 */
function resolvePath(base: string, relative: string) {
  const stack = base.split('/');
  stack.pop(); // remove filename
  
  const parts = relative.split('/');
  for (const part of parts) {
    if (part === '.') continue;
    if (part === '..') stack.pop();
    else stack.push(part);
  }
  return stack.join('/');
}

/**
 * Extracts raw text from an EPUB file.
 * Unzips -> Finds OPF -> Reads Spine -> Extracts text from HTML chapters.
 */
export const parseEpub = async (file: File): Promise<string> => {
  const zip = await JSZip.loadAsync(file);

  // 1. Find the OPF file path from META-INF/container.xml
  const containerXml = await parseXml(zip, "META-INF/container.xml");
  if (!containerXml) throw new Error("Invalid EPUB: META-INF/container.xml missing");

  const rootFileNode = containerXml.querySelector("rootfile");
  const opfPath = rootFileNode?.getAttribute("full-path");
  if (!opfPath) throw new Error("Invalid EPUB: No rootfile in container.xml");

  // 2. Parse the OPF file
  const opfXml = await parseXml(zip, opfPath);
  if (!opfXml) throw new Error("Invalid EPUB: OPF file missing");

  // 3. Get the Manifest (id -> href)
  const manifestItems = Array.from(opfXml.querySelectorAll("manifest > item"));
  const manifest: Record<string, string> = {};
  manifestItems.forEach((item: any) => {
    manifest[item.getAttribute("id")] = item.getAttribute("href");
  });

  // 4. Get the Spine (order of content)
  const spineItems = Array.from(opfXml.querySelectorAll("spine > itemref"));
  
  let fullText = "";

  // 5. Iterate spine, load HTML, strip tags
  for (const item of spineItems) {
    const idref = (item as Element).getAttribute("idref");
    if (idref && manifest[idref]) {
      const relativeHref = manifest[idref];
      // The href in manifest is relative to the OPF file location
      const absolutePath = resolvePath(opfPath, relativeHref);
      
      const htmlFile = zip.file(absolutePath);
      if (htmlFile) {
        const htmlContent = await htmlFile.async("text");
        // Parse HTML string to DOM to strip tags easily
        const doc = new DOMParser().parseFromString(htmlContent, "text/html");
        // Extract text content, adding some spacing for readability
        fullText += doc.body.textContent + "\n\n";
      }
    }
  }

  if (fullText.length < 100) {
    throw new Error("EPUB text extraction failed or file is empty.");
  }

  return fullText;
};

/**
 * Generates podcast script and intro.
 * Accepts base64 data. If mimeType is text/plain, it treats it as extracted text.
 */
export const generatePodcastScript = async (
  fileBase64: string,
  mimeType: string,
  customPrompt?: string
): Promise<PodcastContent> => {
  const ai = getClient();
  const prompt = customPrompt || DEFAULT_SCRIPT_PROMPT;

  try {
    const response = await ai.models.generateContent({
      model: "gemini-3-pro-preview", 
      contents: {
        parts: [
          {
            inlineData: {
              mimeType: mimeType,
              data: fileBase64,
            },
          },
          { text: prompt },
        ],
      },
      config: {
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            title: { type: Type.STRING, description: "The catchy title of the podcast episode" },
            intro: { type: Type.STRING, description: "The show notes/introduction for the episode" },
            script: { type: Type.STRING, description: "The full podcast script content" },
          },
          required: ["title", "intro", "script"],
        },
      },
    });

    const text = response.text;
    if (!text) throw new Error("No response from Gemini");

    return JSON.parse(text) as PodcastContent;
  } catch (error) {
    console.error("Gemini Script Error:", error);
    throw error;
  }
};

/**
 * Generates a cover image.
 * Support user defined model selection and style.
 */
export const generatePodcastCover = async (
  bookTitle: string,
  useCleanMode: boolean = false,
  modelName: string = "gemini-2.5-flash-image"
): Promise<string> => {
  const ai = getClient();

  // User's requested prompt with dynamic book title
  const userPrompt = `我是个播客，我的播客名字叫《nothing impossible》我要在小宇宙里发布一个读书播客节目，这一集讲“${bookTitle}”这本书，请帮我设计一个正方形的单集封面。`;

  // Alternative prompt for clean art (avoids garbled text)
  const cleanPrompt = `Design a high-quality, artistic, square podcast cover for a book episode about "${bookTitle}". The style should be abstract, emotional, and visually striking. Important: Do NOT include any text or characters on the image. Focus on visual storytelling and symbolism related to the book's theme.`;

  const finalPrompt = useCleanMode ? cleanPrompt : userPrompt;

  try {
    const response = await ai.models.generateContent({
      model: modelName,
      contents: {
        parts: [{ text: finalPrompt }],
      },
      config: {
        imageConfig: {
          aspectRatio: "1:1"
        }
      },
    });

    const parts = response.candidates?.[0]?.content?.parts;
    if (!parts) throw new Error("No image generated");

    for (const part of parts) {
      if (part.inlineData && part.inlineData.data) {
        return `data:${part.inlineData.mimeType || 'image/png'};base64,${part.inlineData.data}`;
      }
    }
    
    throw new Error("No image data found in response");

  } catch (error) {
    console.error("Gemini Image Error:", error);
    throw error;
  }
};

export const fileToGenerativePart = (file: File): Promise<string> => {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const base64String = reader.result as string;
      // Remove data url prefix (e.g. "data:application/pdf;base64,")
      const base64Data = base64String.split(',')[1];
      resolve(base64Data);
    };
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
};

/**
 * Helper to convert raw string to base64 for API consumption
 */
export const stringToBase64 = (str: string): string => {
  // Use TextEncoder to handle UTF-8 characters correctly before btoa
  const bytes = new TextEncoder().encode(str);
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return window.btoa(binary);
};