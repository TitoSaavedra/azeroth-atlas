// Minimal JSON reader and writer for the reference harness.
#include "json.hpp"

#include <cmath>
#include <cstring>

namespace refbench
{

namespace
{

/// Recursive descent parser over a text buffer. Nesting depth is bounded by kMaxDepth.
class Parser
{
public:
    explicit Parser(const std::string& source) : src_(source) {}

    /// Parses the whole buffer as one value followed by optional whitespace.
    Json parseDocument()
    {
        Json root = parseValue(0);
        skipSpace();
        if (pos_ != src_.size())
        {
            fail("trailing characters");
        }
        return root;
    }

private:
    static constexpr int kMaxDepth = 64;

    [[noreturn]] void fail(const std::string& what) const
    {
        throw std::runtime_error("json parse error at byte " + std::to_string(pos_) + ": " + what);
    }

    void skipSpace()
    {
        while (pos_ < src_.size())
        {
            const char c = src_[pos_];
            const bool isSpace = c == ' ' || c == '\n' || c == '\r' || c == '\t';
            if (!isSpace)
            {
                break;
            }
            ++pos_;
        }
    }

    void expect(char c)
    {
        if (pos_ >= src_.size() || src_[pos_] != c)
        {
            fail(std::string("expected '") + c + "'");
        }
        ++pos_;
    }

    bool consumeWord(const char* word)
    {
        const size_t length = std::strlen(word);
        if (src_.compare(pos_, length, word) == 0)
        {
            pos_ += length;
            return true;
        }
        return false;
    }

    Json parseValue(int depth)
    {
        if (depth > kMaxDepth)
        {
            fail("nesting too deep");
        }
        skipSpace();
        if (pos_ >= src_.size())
        {
            fail("unexpected end");
        }
        const char c = src_[pos_];
        Json value;
        if (c == '{')
        {
            parseObject(value, depth);
        }
        else if (c == '[')
        {
            parseArray(value, depth);
        }
        else if (c == '"')
        {
            value.kind = Json::Kind::String;
            value.text = parseString();
        }
        else if (consumeWord("true"))
        {
            value.kind = Json::Kind::Bool;
            value.boolean = true;
        }
        else if (consumeWord("false"))
        {
            value.kind = Json::Kind::Bool;
            value.boolean = false;
        }
        else if (consumeWord("null"))
        {
            value.kind = Json::Kind::Null;
        }
        else
        {
            value.kind = Json::Kind::Number;
            value.number = parseNumber();
        }
        return value;
    }

    void parseObject(Json& out, int depth)
    {
        out.kind = Json::Kind::Object;
        expect('{');
        skipSpace();
        if (pos_ < src_.size() && src_[pos_] == '}')
        {
            ++pos_;
            return;
        }
        while (true)
        {
            skipSpace();
            std::string name = parseString();
            skipSpace();
            expect(':');
            out.keys.push_back(std::move(name));
            out.values.push_back(parseValue(depth + 1));
            skipSpace();
            if (pos_ < src_.size() && src_[pos_] == ',')
            {
                ++pos_;
                continue;
            }
            expect('}');
            return;
        }
    }

    void parseArray(Json& out, int depth)
    {
        out.kind = Json::Kind::Array;
        expect('[');
        skipSpace();
        if (pos_ < src_.size() && src_[pos_] == ']')
        {
            ++pos_;
            return;
        }
        while (true)
        {
            out.items.push_back(parseValue(depth + 1));
            skipSpace();
            if (pos_ < src_.size() && src_[pos_] == ',')
            {
                ++pos_;
                continue;
            }
            expect(']');
            return;
        }
    }

    std::string parseString()
    {
        expect('"');
        std::string result;
        while (pos_ < src_.size())
        {
            const char c = src_[pos_++];
            if (c == '"')
            {
                return result;
            }
            if (c != '\\')
            {
                result.push_back(c);
                continue;
            }
            if (pos_ >= src_.size())
            {
                fail("bad escape");
            }
            const char escape = src_[pos_++];
            switch (escape)
            {
                case 'n':
                    result.push_back('\n');
                    break;
                case 't':
                    result.push_back('\t');
                    break;
                case 'r':
                    result.push_back('\r');
                    break;
                case 'b':
                    result.push_back('\b');
                    break;
                case 'f':
                    result.push_back('\f');
                    break;
                case 'u':
                    appendUnicode(result);
                    break;
                default:
                    result.push_back(escape);
                    break;
            }
        }
        fail("unterminated string");
    }

    // The scene file is ASCII. A \uXXXX escape of a code point below 0x80 is decoded, any other becomes '?'.
    void appendUnicode(std::string& result)
    {
        if (pos_ + 4 > src_.size())
        {
            fail("bad unicode escape");
        }
        const unsigned long code = std::strtoul(src_.substr(pos_, 4).c_str(), nullptr, 16);
        pos_ += 4;
        const bool isAscii = code < 0x80;
        result.push_back(isAscii ? static_cast<char>(code) : '?');
    }

    double parseNumber()
    {
        const char* begin = src_.c_str() + pos_;
        char* end = nullptr;
        const double number = std::strtod(begin, &end);
        if (end == begin)
        {
            fail("expected a value");
        }
        pos_ += static_cast<size_t>(end - begin);
        return number;
    }

    const std::string& src_;
    size_t pos_ = 0;
};

}  // namespace

Json parseJson(const std::string& source)
{
    Parser parser(source);
    return parser.parseDocument();
}

void JsonWriter::newline()
{
    out_.push_back('\n');
    out_.append(firstInScope_.size() * 2, ' ');
}

void JsonWriter::separator()
{
    if (afterKey_)
    {
        afterKey_ = false;
        return;
    }
    if (firstInScope_.empty())
    {
        return;
    }
    if (!firstInScope_.back())
    {
        out_.push_back(',');
    }
    firstInScope_.back() = false;
    newline();
}

void JsonWriter::writeEscaped(const std::string& text)
{
    out_.push_back('"');
    for (const char c : text)
    {
        if (c == '"' || c == '\\')
        {
            out_.push_back('\\');
            out_.push_back(c);
        }
        else if (c == '\n')
        {
            out_ += "\\n";
        }
        else if (static_cast<unsigned char>(c) < 0x20)
        {
            char buffer[8];
            std::snprintf(buffer, sizeof(buffer), "\\u%04x", static_cast<unsigned>(static_cast<unsigned char>(c)));
            out_ += buffer;
        }
        else
        {
            out_.push_back(c);
        }
    }
    out_.push_back('"');
}

void JsonWriter::beginObject()
{
    separator();
    out_.push_back('{');
    firstInScope_.push_back(true);
}

void JsonWriter::endObject()
{
    const bool wasEmpty = firstInScope_.back();
    firstInScope_.pop_back();
    if (!wasEmpty)
    {
        newline();
    }
    out_.push_back('}');
}

void JsonWriter::beginArray()
{
    separator();
    out_.push_back('[');
    firstInScope_.push_back(true);
}

void JsonWriter::endArray()
{
    const bool wasEmpty = firstInScope_.back();
    firstInScope_.pop_back();
    if (!wasEmpty)
    {
        newline();
    }
    out_.push_back(']');
}

void JsonWriter::key(const std::string& name)
{
    separator();
    writeEscaped(name);
    out_ += ": ";
    afterKey_ = true;
}

void JsonWriter::value(const std::string& text)
{
    separator();
    writeEscaped(text);
}

void JsonWriter::value(const char* text)
{
    value(std::string(text));
}

void JsonWriter::number(double number, int digits)
{
    separator();
    if (!std::isfinite(number))
    {
        out_ += "null";
        return;
    }
    char buffer[40];
    std::snprintf(buffer, sizeof(buffer), "%.*g", digits, number);
    out_ += buffer;
}

void JsonWriter::integer(long long number)
{
    separator();
    out_ += std::to_string(number);
}

void JsonWriter::boolean(bool flag)
{
    separator();
    out_ += flag ? "true" : "false";
}

void JsonWriter::null()
{
    separator();
    out_ += "null";
}

}  // namespace refbench
